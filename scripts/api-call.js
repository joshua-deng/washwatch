import { writeFile, mkdir, readFile } from "fs/promises"

const API_URL = "https://cpw-tracker.p.rapidapi.com/"
const API_KEY = process.env.RAPIDAPI_KEY

if (!API_KEY) {
  console.error("Error: RAPIDAPI_KEY environment variable is required")
  process.exit(1)
}

function getDateRange() {
  const now = new Date()
  const endTime = now
  const startTime = new Date(now)
  startTime.setDate(startTime.getDate() - 7) // Full week lookback
  return {
    startTime: startTime.toISOString(),
    endTime: endTime.toISOString()
  }
}

/**
 * Fetch wash trading and market manipulation signals from CPW API
 * Queries multiple entity categories to build comprehensive coverage
 */
async function fetchData() {
  const { startTime, endTime } = getDateRange()
  console.log(`Fetching data for period: ${startTime} to ${endTime}`)

  const queries = [
    { entities: "crypto exchanges", topic: "wash trading" },
    { entities: "crypto exchanges", topic: "market manipulation" },
    { entities: "crypto exchanges", topic: "fake volume" },
    { entities: "DeFi protocols", topic: "market manipulation" },
  ]

  const allResults = []

  for (const query of queries) {
    try {
      const response = await fetch(API_URL, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-rapidapi-host": "cpw-tracker.p.rapidapi.com",
          "x-rapidapi-key": API_KEY,
        },
        body: JSON.stringify({ ...query, startTime, endTime }),
      })

      if (!response.ok) {
        console.warn(`Query failed for ${query.entities}/${query.topic}: ${response.status}`)
        continue
      }

      const data = await response.json()
      const results = Array.isArray(data) ? data : []
      console.log(`  ${query.entities} / ${query.topic}: ${results.length} results`)

      for (const item of results) {
        item._query = `${query.entities} / ${query.topic}`
        allResults.push(item)
      }
    } catch (err) {
      console.warn(`Error fetching ${query.entities}/${query.topic}: ${err.message}`)
    }
  }

  // Deduplicate by eventSummary similarity (exact match on first 100 chars)
  const seen = new Set()
  const deduped = allResults.filter(item => {
    const key = (item.eventSummary || "").slice(0, 100)
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })

  console.log(`Total unique results: ${deduped.length}`)
  return deduped
}

/**
 * Classify severity based on event content
 */
function classifySeverity(event) {
  const text = (event.eventSummary || "").toLowerCase()
  if (text.includes("billion") || text.includes("massive") || text.includes("systemic")) return "critical"
  if (text.includes("million") || text.includes("significant") || text.includes("major")) return "high"
  if (text.includes("suspected") || text.includes("alleged") || text.includes("warning")) return "medium"
  return "low"
}

/**
 * Generate AI analysis summary using GitHub Models
 */
async function generateAnalysis(events) {
  const token = process.env.GITHUB_TOKEN
  if (!token || events.length === 0) {
    return {
      summary: events.length === 0
        ? "No wash trading or market manipulation signals detected this week."
        : "AI analysis unavailable — raw signals provided below.",
      riskLevel: events.length === 0 ? "low" : "elevated",
      keyFindings: []
    }
  }

  const eventText = events.map(e =>
    `[${e.timestamp}] ${e.entities}: ${e.eventSummary?.slice(0, 300)}`
  ).join("\n\n")

  try {
    const response = await fetch("https://models.inference.ai.azure.com/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${token}`
      },
      body: JSON.stringify({
        model: "gpt-4o-mini",
        messages: [
          {
            role: "system",
            content: "You are a cryptocurrency market surveillance analyst specializing in wash trading detection. Produce a concise weekly brief analyzing the signals below. Output valid JSON with fields: summary (2-3 sentences), riskLevel (low/elevated/high/critical), keyFindings (array of strings, max 5 items). Be evidence-based and avoid speculation."
          },
          {
            role: "user",
            content: `Analyze these market manipulation signals from the past week:\n\n${eventText}`
          }
        ],
        temperature: 0.3,
        max_tokens: 500
      })
    })

    if (!response.ok) throw new Error(`GitHub Models API: ${response.status}`)
    const result = await response.json()
    const content = result.choices?.[0]?.message?.content || ""

    // Parse JSON from response (handle markdown code blocks)
    const jsonStr = content.replace(/```json?\n?/g, "").replace(/```/g, "").trim()
    return JSON.parse(jsonStr)
  } catch (err) {
    console.warn(`AI analysis failed: ${err.message}`)
    return {
      summary: "AI analysis unavailable — raw signals provided below.",
      riskLevel: events.length > 3 ? "elevated" : "low",
      keyFindings: []
    }
  }
}

async function saveData(events, analysis) {
  const sorted = events.sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp))

  // Add severity classification
  const enriched = sorted.map(event => ({
    ...event,
    severity: classifySeverity(event),
  }))

  const output = {
    generatedAt: new Date().toISOString(),
    periodDays: 7,
    totalSignals: enriched.length,
    analysis,
    signals: enriched
  }

  await mkdir("data", { recursive: true })
  await writeFile("data/events.json", JSON.stringify(output, null, 2))

  // Append to history file for trend tracking
  try {
    let history = []
    try {
      const raw = await readFile("data/history.json", "utf-8")
      history = JSON.parse(raw)
    } catch { /* first run */ }

    history.push({
      week: new Date().toISOString().slice(0, 10),
      totalSignals: enriched.length,
      riskLevel: analysis.riskLevel,
      criticalCount: enriched.filter(e => e.severity === "critical").length,
      highCount: enriched.filter(e => e.severity === "high").length,
    })

    // Keep last 52 weeks
    if (history.length > 52) history = history.slice(-52)
    await writeFile("data/history.json", JSON.stringify(history, null, 2))
  } catch (err) {
    console.warn(`History update failed: ${err.message}`)
  }

  console.log(`Saved ${enriched.length} signals to data/events.json`)
}

async function updateData() {
  try {
    const events = await fetchData()
    const analysis = await generateAnalysis(events)
    await saveData(events, analysis)
    console.log("Update completed successfully")
  } catch (error) {
    console.error("Update failed:", error.message)
    process.exit(1)
  }
}

updateData()

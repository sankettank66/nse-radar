const BASE = process.argv[2] || "http://localhost:3000";

async function capture() {
  const start = Date.now();
  try {
    const headers = process.env.CRON_SECRET
      ? { Authorization: `Bearer ${process.env.CRON_SECRET}` }
      : {};
    const res = await fetch(`${BASE}/api/scanner/capture`, { method: "POST", headers });
    const json = await res.json();
    const elapsed = ((Date.now() - start) / 1000).toFixed(1);
    console.log(`[${new Date().toLocaleTimeString()}] +${elapsed}s`, JSON.stringify(json));
  } catch (err) {
    console.error(`[${new Date().toLocaleTimeString()}] fetch failed:`, err.message);
  }
}

console.log(`Hitting ${BASE}/api/scanner/capture every 5 minutes — Ctrl+C to stop`);
capture();
setInterval(capture, 5 * 60 * 1000);

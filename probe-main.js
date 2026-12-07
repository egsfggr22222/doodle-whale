const e = require("electron")
console.log("type:", typeof e, "app:", typeof (e && e.app), "keys:", e && Object.keys(e).slice(0,5))
console.log("process.type:", process.type, "versions.electron:", process.versions.electron)

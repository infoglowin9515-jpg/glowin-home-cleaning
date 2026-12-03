const http = require("http");
const fs = require("fs");
const path = require("path");

const PORT = Number(process.env.PORT || 8080);
const ROOT = __dirname;
const DB_FILE = path.join(ROOT, ".local-dev-db.json");

// Local development defaults (only used when SUPABASE_URL is not configured)
if (!process.env.SUPABASE_URL) {
  process.env.NODE_ENV = "test";
  process.env.SUPABASE_URL = "https://local-dev.supabase.co";
  process.env.SUPABASE_SERVICE_ROLE_KEY = "local-dev-key";
  process.env.SESSION_SECRET = process.env.SESSION_SECRET || "glowin-local-dev-session-secret-32chars-min";
  process.env.ADMIN_BOOTSTRAP_USERNAME = process.env.ADMIN_BOOTSTRAP_USERNAME || "admin";
  process.env.ADMIN_BOOTSTRAP_PASSWORD = process.env.ADMIN_BOOTSTRAP_PASSWORD || "GlowInAdmin123!";
  process.env.ADMIN_RECOVERY_CODE = process.env.ADMIN_RECOVERY_CODE || "GLOWIN-RECOVERY-2026";

  const loadDb = () => {
    try {
      if (fs.existsSync(DB_FILE)) return JSON.parse(fs.readFileSync(DB_FILE, "utf8"));
    } catch {}
    return {
      site_settings: [],
      site_revisions: [],
      admin_users: [],
      login_attempts: [],
      password_resets: [],
      activity_logs: []
    };
  };
  const saveDb = (db) => fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2));

  const origFetch = global.fetch;
  global.fetch = async (url, options = {}) => {
    const u = new URL(url);
    if (u.hostname !== "local-dev.supabase.co") {
      return origFetch(url, options);
    }
    const db = loadDb();
    const method = (options.method || "GET").toUpperCase();

    if (u.pathname.startsWith("/storage/v1/object/")) {
      const rel = u.pathname.replace("/storage/v1/object/", "");
      const uploadsDir = path.join(ROOT, "assets", "uploads");
      fs.mkdirSync(uploadsDir, { recursive: true });
      const fileName = path.basename(rel);
      fs.writeFileSync(path.join(uploadsDir, fileName), options.body);
      return new Response(JSON.stringify({ Key: rel }), { status: 200 });
    }

    if (u.pathname.startsWith("/rest/v1/")) {
      const table = u.pathname.replace("/rest/v1/", "");
      const rows = db[table];
      if (!rows) return new Response(JSON.stringify({ error: `Unknown table ${table}` }), { status: 404 });

      const applyFilters = (list) => {
        let out = [...list];
        for (const [k, v] of u.searchParams.entries()) {
          if (["select", "order", "limit"].includes(k)) continue;
          if (v.startsWith("eq.")) {
            const target = v.slice(3);
            out = out.filter((r) => String(r[k]) === target);
          } else if (v.startsWith("gte.")) {
            const target = v.slice(4);
            out = out.filter((r) => String(r[k]) >= target);
          }
        }
        const order = u.searchParams.get("order");
        if (order) {
          const [col, dir] = order.split(".");
          out.sort((a, b) => (dir === "desc" ? (a[col] < b[col] ? 1 : -1) : a[col] > b[col] ? 1 : -1));
        }
        const limit = u.searchParams.get("limit");
        if (limit) out = out.slice(0, Number(limit));
        return out;
      };

      if (method === "GET") {
        return new Response(JSON.stringify(applyFilters(rows)), { status: 200 });
      }
      if (method === "POST") {
        const payload = JSON.parse(options.body);
        const record = {
          id: payload.id || `${table}-${rows.length + 1}-${Date.now()}`,
          created_at: payload.created_at || new Date().toISOString(),
          updated_at: payload.updated_at || new Date().toISOString(),
          published_at: payload.published_at || new Date().toISOString(),
          failed_attempts: 0,
          ...payload
        };
        rows.push(record);
        saveDb(db);
        return new Response(JSON.stringify([record]), { status: 201 });
      }
      if (method === "PATCH") {
        const patch = JSON.parse(options.body);
        const matched = applyFilters(rows);
        matched.forEach((r) => Object.assign(r, patch));
        saveDb(db);
        return new Response(JSON.stringify(matched), { status: 200 });
      }
    }
    return new Response("Not found", { status: 404 });
  };
}

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon"
};

const FUNCTIONS = {
  "health": require("./netlify/functions/health"),
  "public-site": require("./netlify/functions/public-site"),
  "auth-login": require("./netlify/functions/auth-login"),
  "auth-logout": require("./netlify/functions/auth-logout"),
  "auth-session": require("./netlify/functions/auth-session"),
  "auth-reset": require("./netlify/functions/auth-reset"),
  "admin-config": require("./netlify/functions/admin-config"),
  "admin-upload": require("./netlify/functions/admin-upload"),
  "admin-logs": require("./netlify/functions/admin-logs")
};

const server = http.createServer(async (req, res) => {
  const urlObj = new URL(req.url, `http://localhost:${PORT}`);
  const pathname = urlObj.pathname;

  // Map local uploaded storage URLs to assets/uploads/
  if (pathname.startsWith("/storage/v1/object/public/glowin-assets/")) {
    const fileName = path.basename(pathname);
    const localFile = path.join(ROOT, "assets", "uploads", fileName);
    if (fs.existsSync(localFile)) {
      const ext = path.extname(localFile).toLowerCase();
      res.writeHead(200, { "Content-Type": MIME[ext] || "application/octet-stream" });
      return fs.createReadStream(localFile).pipe(res);
    }
  }

  // API / Netlify Functions routes
  if (pathname.startsWith("/api/") || pathname.startsWith("/.netlify/functions/")) {
    const fnName = pathname.replace(/^\/(api|\.netlify\/functions)\//, "").split("/")[0];
    const fn = FUNCTIONS[fnName];
    if (!fn) {
      res.writeHead(404, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ error: `Function ${fnName} not found` }));
    }
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", async () => {
      try {
        const body = Buffer.concat(chunks).toString("utf8");
        const event = {
          httpMethod: req.method,
          headers: req.headers,
          body,
          isBase64Encoded: false
        };
        const result = await fn.handler(event);
        const headers = { ...(result.headers || {}) };
        if (headers["Set-Cookie"]) {
          headers["Set-Cookie"] = headers["Set-Cookie"].replace(/;\s*Secure/gi, "");
        }
        res.writeHead(result.statusCode || 200, headers);
        res.end(result.body || "");
      } catch (err) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: err.message }));
      }
    });
    return;
  }

  // Static files
  let relPath = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
  if (relPath.endsWith("/")) relPath += "index.html";
  let filePath = path.resolve(ROOT, relPath);

  if (!filePath.startsWith(ROOT)) {
    res.writeHead(403);
    return res.end("Forbidden");
  }
  if (fs.existsSync(filePath) && fs.statSync(filePath).isDirectory()) {
    filePath = path.join(filePath, "index.html");
  }
  if (!fs.existsSync(filePath)) {
    res.writeHead(404, { "Content-Type": "text/plain" });
    return res.end("Not Found");
  }

  const ext = path.extname(filePath).toLowerCase();
  res.writeHead(200, { "Content-Type": MIME[ext] || "application/octet-stream" });
  fs.createReadStream(filePath).pipe(res);
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`GlowIn Website running at http://localhost:${PORT}`);
  console.log(`Admin Dashboard running at http://localhost:${PORT}/admin/`);
});

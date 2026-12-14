import express from "express";
import fetch from "node-fetch";
import cors from "cors";
import "dotenv/config";
import crypto from "crypto";
import FormData from "form-data";
import multer from "multer";
import dns from "dns";

dns.setDefaultResultOrder("ipv4first");

const upload = multer();
const app = express();
const PORT = process.env.PORT || 3001;

// ===== CONFIG =====
const DATACUBE_BASE = "https://datacube.uxlivinglab.online/api/v2";
const DATACUBE_API_KEY = process.env.DATACUBE_API_KEY;
const DB_ID = "69985c0844ca8a1af7fd639e";

// ===== STARTUP CHECKS =====
console.log("========================================");
console.log("  QR Manager Server Starting");
console.log("========================================");
console.log(`  PORT            : ${PORT}`);
console.log(`  DATACUBE_BASE   : ${DATACUBE_BASE}`);
console.log(`  DB_ID           : ${DB_ID}`);
console.log(`  DATACUBE_API_KEY: ${DATACUBE_API_KEY ? "SET (" + DATACUBE_API_KEY.slice(0, 6) + "...)" : "NOT SET ⚠️"}`);
console.log("========================================");

// ===== MIDDLEWARE =====
app.use(cors({
  origin: "*",
  methods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
  allowedHeaders: ["Content-Type", "Authorization"]
}));
app.use(express.json({ limit: "50mb" }));

// ===== REQUEST LOGGER =====
app.use((req, res, next) => {
  console.log(`\n→ ${req.method} ${req.path} [${new Date().toISOString()}]`);
  next();
});

// ===== HELPERS =====
function authHeaders() {
  return {
    "Content-Type": "application/json",
    "Authorization": `Api-Key ${DATACUBE_API_KEY}`
  };
}

function generateAlias(length = 8) {
  return crypto.randomBytes(length).toString("base64url").slice(0, length);
}

function makeQrName(index, qrId) {
  const padded = String(index + 1).padStart(4, "0");
  return `QR-${padded}-${qrId}`;
}

// Ensure the medsign_links collection exists
async function ensureLinksCollection() {
  const payload = {
    database_id: DB_ID,
    collections: [{
      name: "medsign_links",
      fields: [
        { name: "link_id", type: "string" },
        { name: "email", type: "string" },
        { name: "link_url", type: "string" },
        { name: "batch_id", type: "string" },
        { name: "client_name", type: "string" },
        { name: "client_no", type: "array" },
        { name: "product_details", type: "object" },
        { name: "created_at", type: "string" },
        { name: "status", type: "string" }
      ]
    }]
  };

  try {
    const res = await fetch(`${DATACUBE_BASE}/add_collection`, {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify(payload)
    });
    const data = await res.json();
    console.log("  [ensureLinksCollection] status:", res.status, "| response:", JSON.stringify(data));
  } catch (err) {
    console.warn("  [ensureLinksCollection] setup skipped or already exists:", err.message);
  }
}

// ===== DB HELPER: log all DataCube calls =====
async function datacubeRequest(method, path, body = null, label = "") {
  const url = `${DATACUBE_BASE}${path}`;
  console.log(`  [DataCube] ${method} ${path} ${label ? "(" + label + ")" : ""}`);

  const options = {
    method,
    headers: body
      ? authHeaders()
      : { "Authorization": `Api-Key ${DATACUBE_API_KEY}` }
  };
  if (body) options.body = JSON.stringify(body);

  const res = await fetch(url, options);
  const data = await res.json();

  if (!res.ok) {
    console.error(`  [DataCube] ✗ ${res.status} — ${JSON.stringify(data)}`);
  } else {
    console.log(`  [DataCube] ✓ ${res.status}`);
  }

  return { ok: res.ok, status: res.status, data };
}

// ===== STORE QR TOKEN =====
async function storeQrToken({ alias, target_url, db_id, qr_id, target_app = null }) {
  console.log(`  [storeQrToken] alias=${alias} qr_id=${qr_id} db_id=${db_id} target_app=${target_app}`);

  const payload = {
    database_id: DB_ID,
    collection_name: "qr_tokens",
    documents: [{
      alias,
      target_url,
      db_id: String(db_id),
      qr_id: String(qr_id),
      target_app: target_app || null,
      created_at: new Date().toISOString()
    }]
  };

  const { ok, data } = await datacubeRequest("POST", "/crud", payload, "storeQrToken");
  if (!ok) throw new Error(`Failed to store QR token: ${JSON.stringify(data)}`);
  return data;
}

// ===== FETCH QR TOKEN BY ALIAS =====
async function fetchQrTokenByAlias(alias) {
  const cleanAlias = String(alias || "").trim();

  if (!cleanAlias) {
    throw new Error("Alias is empty");
  }

  if (!DATACUBE_API_KEY) {
    throw new Error("DATACUBE_API_KEY is not configured on the server");
  }

  const params = new URLSearchParams({
    database_id: DB_ID,
    collection_name: "qr_tokens",
    filters: JSON.stringify({ alias: cleanAlias }),
    page: "1",
    page_size: "1"
  });

  const url = `${DATACUBE_BASE}/crud/?${params.toString()}`;

  console.log(
    `  [fetchQrTokenByAlias] Looking up alias=${cleanAlias}`
  );

  console.log(
    `  [fetchQrTokenByAlias] DataCube URL: ${url}`
  );

  const upstreamRes = await fetch(url, {
    method: "GET",
    headers: authHeaders()
  });

  // Read response as text first so HTML/error responses
  // do not cause an unhandled JSON parsing error.
  const rawText = await upstreamRes.text();

  let json;

  try {
    json = rawText ? JSON.parse(rawText) : {};
  } catch (parseError) {
    console.error(
      `[fetchQrTokenByAlias] DataCube returned non-JSON (${upstreamRes.status}):`,
      rawText.slice(0, 500)
    );

    throw new Error(
      `DataCube returned a non-JSON response (HTTP ${upstreamRes.status})`
    );
  }

  // Check HTTP status before attempting to process records.
  if (!upstreamRes.ok) {
    console.error(
      `[fetchQrTokenByAlias] DataCube HTTP ${upstreamRes.status}:`,
      JSON.stringify(json).slice(0, 1000)
    );

    throw new Error(
      `DataCube lookup failed with HTTP ${upstreamRes.status}: ${JSON.stringify(json).slice(0, 500)}`
    );
  }

  // Handle different possible DataCube response formats.
  let docs = [];

  if (Array.isArray(json)) {
    docs = json;
  } else if (Array.isArray(json?.data)) {
    docs = json.data;
  } else if (Array.isArray(json?.records)) {
    docs = json.records;
  } else if (Array.isArray(json?.results)) {
    docs = json.results;
  } else if (Array.isArray(json?.documents)) {
    docs = json.documents;
  } else if (Array.isArray(json?.data?.data)) {
    docs = json.data.data;
  }

  // Find the exact alias rather than blindly returning
  // the first document.
  const record = docs.find(
    doc => String(doc?.alias || "") === cleanAlias
  ) || null;

  console.log(
    `[fetchQrTokenByAlias] HTTP ${upstreamRes.status}; returned=${docs.length}; exact_match=${!!record}`
  );

  if (record) {
    console.log(
      "[fetchQrTokenByAlias] Matched record fields:",
      Object.keys(record).join(", ")
    );
  }

  return record;
}

// ===================================================
// ROUTES
// ===================================================

app.get("/api/health", (req, res) => {
  res.json({ status: "ok", timestamp: new Date().toISOString() });
});

// ---------- ADD COLLECTION ----------
app.post("/api/add_collection", async (req, res) => {
  console.log("  [add_collection] database_id:", req.body?.database_id, "| collections:", req.body?.collections?.map(c => c.name));
  try {
    const r = await fetch(`${DATACUBE_BASE}/add_collection`, {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify(req.body)
    });
    const data = await r.json();
    console.log(`  [add_collection] result: ${r.status} — ${JSON.stringify(data)}`);
    res.status(r.status).json(data);
  } catch (err) {
    console.error("  [add_collection] ERROR:", err.message);
    res.status(500).json({ error: "Proxy error" });
  }
});

// ---------- CRUD POST ----------
app.post("/api/crud", async (req, res) => {
  console.log("  [crud POST] collection:", req.body?.collection_name, "| docs:", req.body?.documents?.length);
  try {
    const r = await fetch(`${DATACUBE_BASE}/crud`, {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify(req.body)
    });
    const data = await r.json();
    console.log(`  [crud POST] result: ${r.status} | inserted_ids:`, data?.inserted_ids);
    res.status(r.status).json(data);
  } catch (err) {
    console.error("  [crud POST] ERROR:", err.message);
    res.status(500).json({ error: "Proxy error" });
  }
});

// ---------- CRUD PUT ----------
app.put("/api/crud", async (req, res) => {
  console.log("  [crud PUT] collection:", req.body?.collection_name, "| filters:", req.body?.filters);
  try {
    const r = await fetch(`${DATACUBE_BASE}/crud`, {
      method: "PUT",
      headers: authHeaders(),
      body: JSON.stringify(req.body)
    });
    const data = await r.json();
    console.log(`  [crud PUT] result: ${r.status}`);
    res.status(r.status).json(data);
  } catch (err) {
    console.error("  [crud PUT] ERROR:", err.message);
    res.status(500).json({ error: "Proxy error" });
  }
});

// ---------- CRUD GET ----------
app.get("/api/crud", async (req, res) => {
  console.log("  [crud GET] collection:", req.query?.collection_name, "| filters:", req.query?.filters);
  try {
    const qs = new URLSearchParams(req.query).toString();
    const r = await fetch(`${DATACUBE_BASE}/crud?${qs}`, {
      headers: authHeaders()
    });
    const data = await r.json();
    const count = Array.isArray(data?.data) ? data.data.length : Array.isArray(data) ? data.length : "?";
    console.log(`  [crud GET] result: ${r.status} | docs returned: ${count}`);
    res.status(r.status).json(data);
  } catch (err) {
    console.error("  [crud GET] ERROR:", err.message);
    res.status(500).json({ error: "Proxy error" });
  }
});

// ---------- LIST COLLECTIONS ----------
app.get("/api/list_collections", async (req, res) => {
  console.log("  [list_collections] database_id:", req.query?.database_id);
  try {
    const qs = new URLSearchParams(req.query).toString();
    const r = await fetch(`${DATACUBE_BASE}/list_collections?${qs}`, {
      headers: authHeaders()
    });
    const data = await r.json();
    console.log(`  [list_collections] result: ${r.status} | collections: ${data?.collections?.length}`);
    res.status(r.status).json(data);
  } catch (err) {
    console.error("  [list_collections] ERROR:", err.message);
    res.status(500).json({ error: "Proxy error" });
  }
});

// ---------- CREATE DATABASE ----------
app.post("/api/create_database", async (req, res) => {
  console.log("  [create_database] db_name:", req.body?.db_name);
  try {
    const r = await fetch(`${DATACUBE_BASE}/create_database`, {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify(req.body)
    });
    const data = await r.json();
    console.log(`  [create_database] result: ${r.status} | new db_id: ${data?.database?.id}`);
    res.status(r.status).json(data);
  } catch (err) {
    console.error("  [create_database] ERROR:", err.message);
    res.status(500).json({ error: "Proxy error" });
  }
});

// ---------- BUILD QR URL ----------
app.post("/api/build_qr_url", async (req, res) => {
  console.log("  [build_qr_url] qr_id:", req.body?.qr_id, "| db_id:", req.body?.db_id, "| target_app:", req.body?.target_app);
  try {
    const { base_url, target_url, db_id, qr_id, target_app = null } = req.body || {};

    if (!base_url || !target_url || !db_id || !qr_id) {
      console.warn("  [build_qr_url] Missing fields:", { base_url: !!base_url, target_url: !!target_url, db_id: !!db_id, qr_id: !!qr_id });
      return res.status(400).json({ error: "Missing required fields: base_url, target_url, db_id, qr_id" });
    }

    const cleanBase = base_url.endsWith("/") ? base_url.slice(0, -1) : base_url;
    const alias = generateAlias(8);
    console.log("  [build_qr_url] generated alias:", alias);

    await storeQrToken({ alias, target_url, db_id, qr_id, target_app });

    const finalUrl = `${cleanBase}?id=${alias}`;
    console.log("  [build_qr_url] final URL:", finalUrl);

    res.json({ url: finalUrl, alias });

  } catch (err) {
    console.error("  [build_qr_url] ERROR:", err.message);
    res.status(500).json({ error: "Failed to build QR URL" });
  }
});

// ---------- GENERATE QR ----------
app.post("/api/generate_qr", upload.single("logo"), async (req, res) => {
  console.log("  [generate_qr] link:", req.body?.link?.slice(0, 60) + "...", "| has logo:", !!req.file);
  try {
    const { link, color } = req.body;
    if (!link || !color) {
      return res.status(400).json({ error: "Missing link or color" });
    }

    const formData = new FormData();
    formData.append("link", link);
    formData.append("color", color);
    if (req.file) {
      formData.append("logo", req.file.buffer, {
        filename: req.file.originalname,
        contentType: req.file.mimetype
      });
    }

    const response = await fetch(
      "https://www.dowellsmartlabelling.uxlivinglab.org/api/v1/qr/create-custom-qr",
      { method: "POST", body: formData, headers: formData.getHeaders() }
    );

    if (!response.ok) {
      const text = await response.text();
      console.error("  [generate_qr] upstream failed:", response.status, text);
      return res.status(response.status).send(text);
    }

    console.log("  [generate_qr] streaming PNG back");
    res.setHeader("Content-Type", "image/png");
    response.body.pipe(res);

  } catch (err) {
    console.error("  [generate_qr] ERROR:", err.message);
    res.status(500).json({ error: "QR generation failed" });
  }
});

// ---------- RESOLVE ALIAS ----------
app.get("/api/resolve/:alias", async (req, res) => {
  const alias = String(req.params.alias || "").trim();

  console.log("  [resolve] alias:", alias);

  if (!alias) {
    return res.status(400).json({
      error: "Missing alias"
    });
  }

  try {
    const record = await fetchQrTokenByAlias(alias);

    // Alias does not exist in DataCube.
    if (!record) {
      console.warn(
        "[resolve] No exact matching alias found in qr_tokens:",
        alias
      );

      return res.status(404).json({
        error: "Alias not found",
        alias,
        collection: "qr_tokens"
      });
    }

    // Record exists, but target URL is missing.
    if (!record.target_url) {
      console.error(
        "[resolve] Matching record has no target_url:",
        JSON.stringify(record)
      );

      return res.status(500).json({
        error: "Alias record is missing target_url",
        alias
      });
    }

    console.log(
      "[resolve] Successfully resolved alias:",
      alias,
      "| qr_id:",
      record.qr_id,
      "| db_id:",
      record.db_id
    );

    return res.json({
      alias: record.alias,
      target_url: record.target_url,
      db_id: record.db_id,
      qr_id: record.qr_id,
      target_app: record.target_app || null,
      created_at: record.created_at
    });

  } catch (err) {
    console.error(
      "[resolve] ERROR:",
      err.stack || err.message || err
    );

    return res.status(502).json({
      error: "Failed to resolve alias",
      details: err.message || "Unknown DataCube lookup error"
    });
  }
});

// ---------- UPDATE QR TOKEN ----------
app.put("/api/update_qr_token", async (req, res) => {
  console.log("  [update_qr_token] alias:", req.body?.alias, "| qr_id:", req.body?.qr_id);
  try {
    const { alias, target_url, db_id, qr_id } = req.body || {};

    if (!alias || !target_url || !db_id || !qr_id) {
      return res.status(400).json({ error: "Missing required fields" });
    }

    const payload = {
      database_id: DB_ID,
      collection_name: "qr_tokens",
      filters: { alias },
      update_data: {
        target_url,
        db_id: String(db_id),
        qr_id: String(qr_id),
        updated_at: new Date().toISOString()
      }
    };

    const r = await fetch(`${DATACUBE_BASE}/crud`, {
      method: "PUT",
      headers: authHeaders(),
      body: JSON.stringify(payload)
    });

    const data = await r.json();
    if (!r.ok) throw new Error(`DataCube update failed: ${JSON.stringify(data)}`);

    console.log("  [update_qr_token] updated OK");
    res.json({ success: true, alias });

  } catch (err) {
    console.error("  [update_qr_token] ERROR:", err.message);
    res.status(500).json({ error: "Failed to update QR token" });
  }
});

// ---------- SETUP PDF COLLECTION ----------
app.post("/api/setup_pdf_collection", async (req, res) => {
  console.log("  [setup_pdf_collection] pdf_db_id:", req.body?.pdf_db_id);
  try {
    const { pdf_db_id } = req.body || {};
    if (!pdf_db_id) return res.status(400).json({ error: "Missing pdf_db_id" });

    const payload = {
      database_id: pdf_db_id,
      collections: [{
        name: "pdf_records",
        fields: [
          { name: "pdf_id", type: "string" },
          { name: "client_name", type: "string" },
          { name: "qr_db_id", type: "string" },
          { name: "email", type: "string" },
          { name: "qr_count", type: "number" },
          { name: "qr_ids", type: "string" },
          { name: "qr_names", type: "string" },
          { name: "date", type: "string" },
          { name: "time", type: "string" },
          { name: "created_at", type: "string" },
          { name: "file_id", type: "string" },
          { name: "signed_url", type: "string" }
        ]
      }]
    };

    const r = await fetch(`${DATACUBE_BASE}/add_collection`, {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify(payload)
    });

    const data = await r.json();
    console.log("  [setup_pdf_collection] result:", r.status, JSON.stringify(data));
    res.json({ success: true, data });

  } catch (err) {
    console.error("  [setup_pdf_collection] ERROR:", err.message);
    res.status(500).json({ error: err.message });
  }
});

// ---------- SAVE PDF RECORD ----------
app.post("/api/save_pdf_record", async (req, res) => {
  console.log("  [save_pdf_record] pdf_id:", req.body?.pdf_id, "| client:", req.body?.client_name, "| qr_count:", req.body?.qr_count);
  try {
    const {
      pdf_db_id, pdf_id, client_name, qr_db_id,
      email, qr_count, qr_ids, qr_names, date, time,
      file_id, signed_url
    } = req.body || {};

    if (!pdf_db_id || !pdf_id || !client_name || !qr_db_id || !email || !qr_count || !qr_ids) {
      const missing = { pdf_db_id: !!pdf_db_id, pdf_id: !!pdf_id, client_name: !!client_name, qr_db_id: !!qr_db_id, email: !!email, qr_count: !!qr_count, qr_ids: !!qr_ids };
      console.warn("  [save_pdf_record] missing fields:", missing);
      return res.status(400).json({ error: "Missing required fields" });
    }

    console.log("  [save_pdf_record] file_id:", file_id, "| signed_url:", signed_url ? signed_url.slice(0, 60) + "..." : "NULL ⚠️");

    const payload = {
      database_id: pdf_db_id,
      collection_name: "pdf_records",
      documents: [{
        pdf_id,
        client_name,
        qr_db_id,
        email,
        qr_count,
        qr_ids: JSON.stringify(qr_ids),
        qr_names: JSON.stringify(qr_names || []),
        date,
        time,
        created_at: new Date().toISOString(),
        file_id: file_id || null,
        signed_url: signed_url || null
      }]
    };

    const r = await fetch(`${DATACUBE_BASE}/crud`, {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify(payload)
    });

    const data = await r.json();
    if (!r.ok) throw new Error(`DataCube error: ${JSON.stringify(data)}`);

    console.log("  [save_pdf_record] saved OK | inserted_ids:", data?.inserted_ids);
    res.json({ success: true, pdf_id });

  } catch (err) {
    console.error("  [save_pdf_record] ERROR:", err.message);
    res.status(500).json({ error: "Failed to save PDF record" });
  }
});

// ---------- UPLOAD PDF ----------
app.post("/api/upload_pdf", async (req, res) => {
  console.log("  [upload_pdf] filename:", req.body?.filename);
  try {
    const { pdf_base64, filename } = req.body || {};

    if (!pdf_base64 || !filename) {
      console.warn("  [upload_pdf] missing pdf_base64 or filename");
      return res.status(400).json({ error: "Missing pdf_base64 or filename" });
    }

    const base64Data = pdf_base64.includes(",")
      ? pdf_base64.split(",")[1]
      : pdf_base64;

    const pdfBuffer = Buffer.from(base64Data, "base64");
    console.log("  [upload_pdf] buffer size:", pdfBuffer.length, "bytes");

    const form = new FormData();
    form.append("file", pdfBuffer, {
      filename: filename,
      contentType: "application/pdf"
    });
    form.append("filename", filename);
    form.append("content_type", "application/pdf");

    console.log("  [upload_pdf] uploading to DataCube...");
    const r = await fetch(`${DATACUBE_BASE}/files/`, {
      method: "POST",
      headers: {
        "Authorization": `Api-Key ${DATACUBE_API_KEY}`,
        ...form.getHeaders()
      },
      body: form
    });

    const data = await r.json();
    console.log("  [upload_pdf] DataCube response:", r.status, JSON.stringify(data));

    if (!r.ok) {
      throw new Error(`DataCube upload failed (${r.status}): ${JSON.stringify(data)}`);
    }

    const fileId = data.file_id || data.fileId || null;
    const signedUrl = data.signed_url || data.signedUrl || data.url || null;

    console.log("  [upload_pdf] file_id:", fileId, "| signed_url:", signedUrl ? signedUrl.slice(0, 60) + "..." : "NULL ⚠️");

    if (!fileId || !signedUrl) {
      throw new Error("DataCube returned no file_id or signed_url. Full response: " + JSON.stringify(data));
    }

    res.json({ success: true, file_id: fileId, signed_url: signedUrl });

  } catch (err) {
    console.error("  [upload_pdf] ERROR:", err.message);
    res.status(500).json({ error: "Failed to upload PDF: " + err.message });
  }
});

// =====================================================================
// PUBLIC API ENDPOINTS
// =====================================================================

// ---------- GET single PDF record ----------
app.get("/api/public/pdf/:pdf_id", async (req, res) => {
  console.log("  [public/pdf] pdf_id:", req.params.pdf_id, "| pdf_db_id:", req.query.pdf_db_id);
  try {
    const { pdf_id } = req.params;
    const { pdf_db_id } = req.query;

    if (!pdf_db_id) return res.status(400).json({ error: "Missing query param: pdf_db_id" });

    const params = new URLSearchParams({
      database_id: pdf_db_id,
      collection_name: "pdf_records",
      filters: JSON.stringify({ pdf_id }),
      page: 1,
      page_size: 1
    });

    const r = await fetch(`${DATACUBE_BASE}/crud?${params}`, { headers: authHeaders() });
    const json = await r.json();
    const docs = Array.isArray(json.data) ? json.data : Array.isArray(json) ? json : [];

    console.log("  [public/pdf] found:", docs.length > 0);
    if (!docs.length) return res.status(404).json({ error: "PDF record not found" });

    const doc = docs[0];
    res.json({
      pdf_id: doc.pdf_id,
      client_name: doc.client_name,
      qr_db_id: doc.qr_db_id,
      email: doc.email,
      qr_count: doc.qr_count,
      qr_ids: JSON.parse(doc.qr_ids || "[]"),
      qr_names: JSON.parse(doc.qr_names || "[]"),
      date: doc.date,
      time: doc.time,
      created_at: doc.created_at,
      file_id: doc.file_id || null,
      signed_url: doc.signed_url || null
    });

  } catch (err) {
    console.error("  [public/pdf] ERROR:", err.message);
    res.status(500).json({ error: "Failed to fetch PDF record" });
  }
});

// ---------- LIST PDF records ----------
app.get("/api/public/pdf", async (req, res) => {
  console.log("  [public/pdf list] pdf_db_id:", req.query.pdf_db_id, "| client:", req.query.client_name);
  try {
    const { pdf_db_id, client_name, page = 1, page_size = 50 } = req.query;
    if (!pdf_db_id) return res.status(400).json({ error: "Missing query param: pdf_db_id" });

    const filters = client_name ? { client_name } : {};
    const params = new URLSearchParams({
      database_id: pdf_db_id,
      collection_name: "pdf_records",
      filters: JSON.stringify(filters),
      page: Number(page),
      page_size: Math.min(Number(page_size), 200)
    });

    const r = await fetch(`${DATACUBE_BASE}/crud?${params}`, { headers: authHeaders() });
    const json = await r.json();
    const docs = Array.isArray(json.data) ? json.data : Array.isArray(json) ? json : [];

    console.log("  [public/pdf list] returned:", docs.length, "records");

    const data = docs.map(doc => ({
      pdf_id: doc.pdf_id,
      client_name: doc.client_name,
      qr_db_id: doc.qr_db_id,
      email: doc.email,
      qr_count: doc.qr_count,
      qr_ids: JSON.parse(doc.qr_ids || "[]"),
      qr_names: JSON.parse(doc.qr_names || "[]"),
      date: doc.date,
      time: doc.time,
      created_at: doc.created_at,
      file_id: doc.file_id || null,
      signed_url: doc.signed_url || null
    }));

    res.json({ data, page: Number(page), page_size: Number(page_size) });

  } catch (err) {
    console.error("  [public/pdf list] ERROR:", err.message);
    res.status(500).json({ error: "Failed to fetch PDF records" });
  }
});

// ---------- GET single QR record ----------
app.get("/api/public/qr/:qr_id", async (req, res) => {
  console.log("  [public/qr] qr_id:", req.params.qr_id, "| client:", req.query.client_name);
  try {
    const { qr_id } = req.params;
    const { client_name } = req.query;

    if (!client_name) return res.status(400).json({ error: "Missing query param: client_name" });

    const params = new URLSearchParams({
      database_id: DB_ID,
      collection_name: client_name,
      filters: JSON.stringify({ qr_id }),
      page: 1,
      page_size: 1
    });

    const r = await fetch(`${DATACUBE_BASE}/crud?${params}`, { headers: authHeaders() });
    const json = await r.json();
    const docs = Array.isArray(json.data) ? json.data : Array.isArray(json) ? json : [];

    console.log("  [public/qr] found:", docs.length > 0);
    if (!docs.length) return res.status(404).json({ error: "QR code not found" });

    const doc = docs[0];
    res.json({
      qr_id: doc.qr_id,
      qr_name: doc.qr_name,
      qr_url: doc.qr_url,
      qr_alias: doc.qr_alias,
      qr_status: doc.qr_status,
      qr_pdf_id: doc.qr_pdf_id || null,
      db_id: doc.db_id,
      date: doc.date,
      time: doc.time
    });

  } catch (err) {
    console.error("  [public/qr] ERROR:", err.message);
    res.status(500).json({ error: "Failed to fetch QR code" });
  }
});

// ---------- LIST QR records ----------
app.get("/api/public/qr", async (req, res) => {
  console.log("  [public/qr list] client:", req.query.client_name, "| pdf_id:", req.query.pdf_id);
  try {
    const { client_name, pdf_id, page = 1, page_size = 50 } = req.query;
    if (!client_name) return res.status(400).json({ error: "Missing query param: client_name" });

    const filters = { qr_status: 1 };
    if (pdf_id) filters.qr_pdf_id = pdf_id;

    const params = new URLSearchParams({
      database_id: DB_ID,
      collection_name: client_name,
      filters: JSON.stringify(filters),
      page: Number(page),
      page_size: Math.min(Number(page_size), 200)
    });

    const r = await fetch(`${DATACUBE_BASE}/crud?${params}`, { headers: authHeaders() });
    const json = await r.json();
    const docs = Array.isArray(json.data) ? json.data : Array.isArray(json) ? json : [];

    console.log("  [public/qr list] returned:", docs.length, "records");

    const data = docs
      .filter(d => d.qr_id !== 0)
      .map(doc => ({
        qr_id: doc.qr_id,
        qr_name: doc.qr_name,
        qr_url: doc.qr_url,
        qr_alias: doc.qr_alias,
        qr_status: doc.qr_status,
        qr_pdf_id: doc.qr_pdf_id || null,
        db_id: doc.db_id,
        date: doc.date,
        time: doc.time
      }));

    res.json({ data, page: Number(page), page_size: Number(page_size) });

  } catch (err) {
    console.error("  [public/qr list] ERROR:", err.message);
    res.status(500).json({ error: "Failed to fetch QR codes" });
  }
});

// ---------- STORE MEDSIGN LINK ----------
app.post("/api/save_medsign_link", async (req, res) => {
  console.log("  [save_medsign_link] email:", req.body?.email, "| link_id:", req.body?.link_id);
  try {
    const {
      email,
      link_id,
      batch_id = "",
      client_name = "",
      client_no = []
    } = req.body || {};

    if (!email || !link_id) {
      return res.status(400).json({ error: "Missing required fields" });
    }

    const link_url = `https://location-map-1.onrender.com/puretrace.html?id=${link_id}`;

    await ensureLinksCollection();

    const payload = {
      database_id: DB_ID,
      collection_name: "medsign_links",
      documents: [{
        link_id,
        email,
        link_url,
        batch_id: String(batch_id),
        client_name: String(client_name),
        client_no: Array.isArray(client_no) ? client_no : (client_no ? [client_no] : []),
        status: "active",
        created_at: new Date().toISOString()
      }]
    };

    const r = await fetch(`${DATACUBE_BASE}/crud`, {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify(payload)
    });

    const data = await r.json();
    if (!r.ok) throw new Error(`DataCube error: ${JSON.stringify(data)}`);

    res.json({ success: true, link_id, link_url });

  } catch (err) {
    console.error("  [save_medsign_link] ERROR:", err.message);
    res.status(500).json({ error: "Failed to save link record" });
  }
});

// Helper to generate a random 8-digit numeric ID string
function generate8DigitId() {
  const prefix = Math.floor(1000 + Math.random() * 9000);
  const suffix = Math.floor(Math.random() * 10000).toString().padStart(4, '0');
  return `${prefix}${suffix}`;
}

// ---------- BATCH GENERATE MEDSIGN LINKS ----------
app.post("/api/generate_medsign_links", async (req, res) => {
  console.log("  [generate_medsign_links] email:", req.body?.email, "| count:", req.body?.count);
  try {
    const { email, count = 1 } = req.body || {};
    if (!email || count < 1) {
      return res.status(400).json({ error: "Email and valid count are required" });
    }

    await ensureLinksCollection();

    const documents = [];
    const generatedUrls = [];

    for (let i = 0; i < count; i++) {
      const unique8DigitId = generate8DigitId();
      const linkUrl = `https://location-map-1.onrender.com/puretrace.html?id=${unique8DigitId}`;

      documents.push({
        link_id: unique8DigitId,
        email: String(email),
        link_url: linkUrl,
        batch_id: "",
        client_name: "",
        client_no: [],
        product_details: [], // Initialized as array for multi-batch storage
        created_at: new Date().toISOString(),
        status: "active"
      });

      generatedUrls.push(linkUrl);
    }

    const payload = {
      database_id: DB_ID,
      collection_name: "medsign_links",
      documents: documents
    };

    const r = await fetch(`${DATACUBE_BASE}/crud`, {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify(payload)
    });

    const data = await r.json();
    if (!r.ok) throw new Error(`DataCube error: ${JSON.stringify(data)}`);

    res.json({
      success: true,
      links: generatedUrls,
      inserted_ids: data?.inserted_ids || []
    });

  } catch (err) {
    console.error("  [generate_medsign_links] ERROR:", err.message);
    res.status(500).json({ error: "Failed to generate links", details: err.message });
  }
});

// ---------- GET LINK DETAILS BY LINK_ID (LOT ID) ----------
app.get("/api/get_medsign_link/:link_id", async (req, res) => {
  try {
    const { link_id } = req.params;
    if (!link_id) {
      return res.status(400).json({ error: "link_id is required" });
    }

    const filters = JSON.stringify({ link_id: String(link_id) });
    const queryUrl = `${DATACUBE_BASE}/crud/?database_id=${DB_ID}&collection_name=medsign_links&filters=${encodeURIComponent(filters)}&page=1&page_size=1`;

    const r = await fetch(queryUrl, {
      method: "GET",
      headers: authHeaders()
    });

    const data = await r.json();
    if (!r.ok) throw new Error(`DataCube error: ${JSON.stringify(data)}`);

    const records = data?.data || [];
    if (records.length === 0) {
      return res.status(404).json({ error: "Link record not found" });
    }

    const record = records[0];

    // 1. Safely parse product_details if stored as a JSON string
    if (typeof record.product_details === "string") {
      try {
        record.product_details = JSON.parse(record.product_details);
      } catch (e) {
        console.warn("Could not parse product_details string:", e.message);
        record.product_details = [];
      }
    }

    // 2. Ensure product_details is always returned as an Array for Lot ID / Multiple Batches
    if (!record.product_details) {
      record.product_details = [];
    } else if (!Array.isArray(record.product_details)) {
      // Backward compatibility: Convert existing single object to a 1-item array
      if (Object.keys(record.product_details).length > 0) {
        record.product_details = [record.product_details];
      } else {
        record.product_details = [];
      }
    }

    res.json({ success: true, record });
  } catch (err) {
    console.error("  [get_medsign_link] ERROR:", err.message);
    res.status(500).json({ error: "Failed to fetch link details" });
  }
});

// ---------- UPDATE PRODUCT DETAILS ARRAY BY LOT ID (LINK_ID) ----------
app.post("/api/update_batch_id", async (req, res) => {
  try {
    const { link_id, batch_id, product_details } = req.body || {};

    if (!link_id) {
      console.error("  [update_batch_id] Missing link_id");
      return res.status(400).json({ error: "link_id (Lot ID) is required" });
    }

    console.log(`  [update_batch_id] Processing Lot ID: ${link_id} | Batch ID: ${batch_id || product_details?.batch_id}`);

    // 1. Query existing document in DataCube using Lot ID (link_id)
    const filtersParam = JSON.stringify({ link_id: String(link_id) });
    const queryUrl = `${DATACUBE_BASE}/crud/?database_id=${DB_ID}&collection_name=medsign_links&filters=${encodeURIComponent(filtersParam)}&page=1&page_size=1`;

    const existingRes = await fetch(queryUrl, {
      method: "GET",
      headers: authHeaders()
    });

    let existingDetailsArray = [];
    if (existingRes.ok) {
      const existingJson = await existingRes.json();
      const existingDocs = existingJson?.data || [];
      if (existingDocs.length > 0) {
        let rawDetails = existingDocs[0].product_details;

        if (typeof rawDetails === "string") {
          try {
            rawDetails = JSON.parse(rawDetails);
          } catch (e) {
            rawDetails = [];
          }
        }

        if (Array.isArray(rawDetails)) {
          existingDetailsArray = rawDetails;
        } else if (rawDetails && typeof rawDetails === "object" && Object.keys(rawDetails).length > 0) {
          existingDetailsArray = [rawDetails];
        }
      }
    }

    // 2. Format and sanitize batch entry
    const effectiveBatchId = String(batch_id || product_details?.batch_id || "DRAFT_TEMP");
    const sanitizedProductDetails = JSON.parse(JSON.stringify(product_details || {}));

    const newBatchEntry = {
      ...sanitizedProductDetails,
      batch_id: effectiveBatchId,
      updated_at: new Date().toISOString()
    };

    // Replace existing draft or matching batch entry, otherwise append
    const existingIndex = existingDetailsArray.findIndex(
      (item) => item.status === "draft" || (item.batch_id && item.batch_id === effectiveBatchId)
    );

    if (existingIndex !== -1) {
      existingDetailsArray[existingIndex] = newBatchEntry;
    } else {
      existingDetailsArray.push(newBatchEntry);
    }

    // 3. Prepare payload for DataCube PUT request
    const payload = {
      database_id: DB_ID,
      collection_name: "medsign_links",
      filters: { link_id: String(link_id) },
      update_data: {
        product_details: existingDetailsArray,
        updated_at: new Date().toISOString()
      },
      update_all_fields: false,
      update_many: true,
      upsert: false
    };

    console.log("  [update_batch_id] Sending PUT to DataCube...");

    const r = await fetch(`${DATACUBE_BASE}/crud`, {
      method: "PUT",
      headers: authHeaders(),
      body: JSON.stringify(payload)
    });

    const rawText = await r.text();
    let data;
    try {
      data = JSON.parse(rawText);
    } catch (parseErr) {
      console.error(`  [update_batch_id] Upstream non-JSON response (${r.status}): ${rawText.slice(0, 200)}`);
      return res.status(r.status || 500).json({
        error: `DataCube returned invalid response (${r.status})`,
        details: rawText.slice(0, 200)
      });
    }

    if (!r.ok) {
      console.error(`  [update_batch_id] DataCube PUT Error (${r.status}):`, JSON.stringify(data));
      return res.status(r.status).json({
        error: "DataCube update rejected request",
        details: data
      });
    }

    console.log(`  [update_batch_id] SUCCESS! Total batches in Lot ${link_id}: ${existingDetailsArray.length}`);
    return res.json({
      success: true,
      updated: data,
      total_batches: existingDetailsArray.length
    });

  } catch (err) {
    console.error("  [update_batch_id] EXCEPTION:", err.message);
    return res.status(500).json({ error: "Failed to update batch_id and product details", details: err.message });
  }
});

// ---------- FILES UPLOAD (GridFS Proxy) ----------
app.post("/api/files", upload.single("file"), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: "No file uploaded" });
    }

    const form = new FormData();
    form.append("file", req.file.buffer, {
      filename: req.file.originalname,
      contentType: req.file.mimetype,
    });

    const r = await fetch(`${DATACUBE_BASE}/files/`, {
      method: "POST",
      headers: {
        "Authorization": `Api-Key ${DATACUBE_API_KEY}`
      },
      body: form
    });

    const data = await r.json();
    console.log(`  [files POST] result: ${r.status} | file_id:`, data?.file_id);
    res.status(r.status).json(data);
  } catch (err) {
    console.error("  [files POST] ERROR:", err.message);
    res.status(500).json({ error: "File upload proxy error" });
  }
});

// ---------- FILES STREAM PROXY ----------
app.get("/api/files/stream/:file_id", async (req, res) => {
  try {
    const { file_id } = req.params;
    if (!file_id) {
      return res.status(400).json({ error: "file_id is required" });
    }

    // 1. Fetch file metadata from DataCube (authenticated via headers)
    const metadataUrl = `${DATACUBE_BASE}/files/${file_id}/`;
    const metaRes = await fetch(metadataUrl, {
      method: "GET",
      headers: authHeaders() // Attaches your Api-Key or Bearer token
    });

    if (!metaRes.ok) {
      const errText = await metaRes.text();
      console.error(`  [files stream GET] DataCube Metadata Error (${metaRes.status}):`, errText);
      return res.status(metaRes.status).send(errText);
    }

    const metaData = await metaRes.json();
    const relativeSignedUrl = metaData?.info?.signed_url;

    if (!relativeSignedUrl) {
      console.error("  [files stream GET] Missing signed_url in metadata response:", metaData);
      return res.status(500).json({ error: "Presigned URL not found in file metadata response." });
    }

    // 2. Extract base origin host (e.g., "https://datacube.uxlivinglab.online")
    const datacubeOrigin = new URL(DATACUBE_BASE).origin;

    // 3. Construct clean target URL without path duplication
    const fullSignedUrl = new URL(relativeSignedUrl, datacubeOrigin).toString();

    // 4. Fetch binary image from the constructed presigned URL
    const imageRes = await fetch(fullSignedUrl);
    if (!imageRes.ok) {
      const errText = await imageRes.text();
      console.error(`  [files stream GET] Signed URL Error (${imageRes.status}):`, errText);
      return res.status(imageRes.status).send(errText);
    }

    // Set content type and stream binary data back to browser
    const contentType = imageRes.headers.get("content-type") || metaData.info.content_type || "image/png";
    res.setHeader("Content-Type", contentType);

    const buffer = await imageRes.arrayBuffer();
    res.send(Buffer.from(buffer));

  } catch (err) {
    console.error("  [files stream GET] ERROR:", err.message);
    res.status(500).json({ error: "File streaming proxy error" });
  }
});

// ---------- SAVE TRACE DETAILS (MULTI-BATCH ARRAY SUPPORT) ----------
app.post("/api/save_trace_details", async (req, res) => {
  console.log("  [save_trace_details] link_id:", req.body?.link_id, "| batch_id:", req.body?.batch_id);
  try {
    const { link_id, batch_id, trace_details } = req.body || {};

    if (!link_id) {
      return res.status(400).json({ error: "link_id (Lot ID) is required" });
    }

    const effectiveBatchId = String(batch_id || trace_details?.batch_id || "BATCH-" + link_id);

    // 1. Fetch existing document from DataCube
    const filtersParam = JSON.stringify({ link_id: String(link_id) });
    const queryUrl = `${DATACUBE_BASE}/crud/?database_id=${DB_ID}&collection_name=medsign_links&filters=${encodeURIComponent(filtersParam)}&page=1&page_size=1`;

    const existingRes = await fetch(queryUrl, {
      method: "GET",
      headers: authHeaders()
    });

    let existingTraceArray = [];
    if (existingRes.ok) {
      const existingJson = await existingRes.json();
      const existingDocs = existingJson?.data || [];
      if (existingDocs.length > 0) {
        let rawTrace = existingDocs[0].trace_details;

        // Parse JSON string if stored as string
        if (typeof rawTrace === "string") {
          try { rawTrace = JSON.parse(rawTrace); } catch (e) { rawTrace = []; }
        }

        // Standardize single object into array if legacy format exists
        if (Array.isArray(rawTrace)) {
          existingTraceArray = rawTrace;
        } else if (rawTrace && typeof rawTrace === "object" && Object.keys(rawTrace).length > 0) {
          existingTraceArray = [rawTrace];
        }
      }
    }

    // 2. Prepare new trace entry for this batch
    const newTraceEntry = {
      ...(trace_details || {}),
      batch_id: effectiveBatchId,
      updated_at: new Date().toISOString()
    };

    // 3. Search for matching batch entry in array
    const existingIndex = existingTraceArray.findIndex(
      (item) => item.batch_id === effectiveBatchId
    );

    if (existingIndex !== -1) {
      // Update existing batch entry
      existingTraceArray[existingIndex] = newTraceEntry;
    } else {
      // Append as new batch entry under same Lot ID
      existingTraceArray.push(newTraceEntry);
    }

    // 4. Update DataCube record
    const payload = {
      database_id: DB_ID,
      collection_name: "medsign_links",
      filters: { link_id: String(link_id) },
      update_data: {
        trace_details: existingTraceArray,
        updated_at: new Date().toISOString()
      },
      update_all_fields: false,
      update_many: true,
      upsert: false
    };

    const r = await fetch(`${DATACUBE_BASE}/crud`, {
      method: "PUT",
      headers: authHeaders(),
      body: JSON.stringify(payload)
    });

    const data = await r.json();
    if (!r.ok) throw new Error(`DataCube error: ${JSON.stringify(data)}`);

    res.json({
      success: true,
      link_id: String(link_id),
      total_batches: existingTraceArray.length,
      trace_details: existingTraceArray
    });

  } catch (err) {
    console.error("  [save_trace_details] ERROR:", err.message);
    res.status(500).json({ error: "Failed to save trace details", details: err.message });
  }
});

// ---------- GET LATEST SCAN LOCATION BY QR_ID ----------
app.get("/api/get_latest_scan/:qr_id", async (req, res) => {
  const { qr_id } = req.params;
  console.log(`\n  [get_latest_scan] Fetching latest scan for QR ID: ${qr_id}`);

  if (!qr_id) {
    return res.status(400).json({ error: "qr_id parameter is required" });
  }

  try {
    const filtersParam = JSON.stringify({
      qr_id: String(qr_id),
      type: "puretrace"
    });

    const queryUrl = `${DATACUBE_BASE}/crud/?database_id=${DB_ID}&collection_name=medsign_qr_scan&filters=${encodeURIComponent(filtersParam)}&page=1&page_size=50`;
    
    console.log(`  [get_latest_scan] Querying DataCube URL: ${queryUrl}`);

    const r = await fetch(queryUrl, {
      method: "GET",
      headers: authHeaders()
    });

    const data = await r.json();
    if (!r.ok) {
      console.error(`  [get_latest_scan] DataCube Error (${r.status}):`, JSON.stringify(data));
      throw new Error(`DataCube returned status ${r.status}`);
    }

    let scans = data?.data || data?.records || [];
    console.log(`  [get_latest_scan] Total raw documents returned: ${scans.length}`);

    // Filter strictly by qr_id and type
    scans = scans.filter(s => String(s.qr_id) === String(qr_id) && s.type === "puretrace");
    console.log(`  [get_latest_scan] Documents after filtering: ${scans.length}`);

    if (scans.length === 0) {
      console.warn(`  [get_latest_scan] No matching scan entries found for QR ID: ${qr_id}`);
      return res.json({ success: true, latest_scan: null });
    }

    // Sort descending by scanned_at timestamp to ensure latest record
    scans.sort((a, b) => new Date(b.scanned_at || 0) - new Date(a.scanned_at || 0));

    const latest = scans[0];
    let lat = latest.latitude || "";
    let lng = latest.longitude || "";

    if ((!lat || !lng) && latest.location_coordinates) {
      const parts = latest.location_coordinates.split(",").map(p => p.trim());
      lat = parts[0] || "";
      lng = parts[1] || "";
    }

    const result = {
      qr_id: latest.qr_id,
      latitude: lat,
      longitude: lng,
      location_coordinates: (lat && lng) ? `${lat}, ${lng}` : (latest.location_coordinates || ""),
      scanned_at: latest.scanned_at ? new Date(latest.scanned_at).toLocaleString() : "Recently Scanned"
    };

    console.log("  [get_latest_scan] ✓ Latest Scan Resolved:", result);
    return res.json({ success: true, latest_scan: result });

  } catch (err) {
    console.error("  [get_latest_scan] EXCEPTION:", err.message);
    res.status(500).json({ error: "Failed to fetch scan location", details: err.message });
  }
});

// ---------- PUBLIC API: GET CLIENT NAME & LOGO BY QR CODE ID ----------
app.get("/api/get_client_info/:qr_id", async (req, res) => {
  console.log("  [get_client_info] qr_id:", req.params.qr_id);
  try {
    const { qr_id } = req.params;

    if (!qr_id) {
      return res.status(400).json({ error: "QR Code ID is required" });
    }

    // 1. Query medsign_links collection by link_id (QR ID)
    const filters = JSON.stringify({ link_id: String(qr_id) });
    const queryUrl = `${DATACUBE_BASE}/crud/?database_id=${DB_ID}&collection_name=medsign_links&filters=${encodeURIComponent(filters)}&page=1&page_size=1`;

    const r = await fetch(queryUrl, {
      method: "GET",
      headers: authHeaders()
    });

    const data = await r.json();
    if (!r.ok) throw new Error(`DataCube error: ${JSON.stringify(data)}`);

    const records = data?.data || [];
    if (records.length === 0) {
      return res.status(404).json({ error: "QR Code ID not found" });
    }

    const record = records[0];

    // Safely parse product_details if stored as JSON string
    let productDetails = record.product_details || [];
    if (typeof productDetails === "string") {
      try {
        productDetails = JSON.parse(productDetails);
      } catch (e) {
        productDetails = [];
      }
    }

    // Select primary active batch or first available detail entry
    const primaryBatch = Array.isArray(productDetails)
      ? (productDetails.find(b => b.status !== "draft") || productDetails[0] || {})
      : productDetails;

    // Extract Client / Brand Name
    const clientName = record.client_name || primaryBatch.marketed_by || primaryBatch.manufactured_by || primaryBatch.product_name || "Unknown Client";

    // 2. Safely extract file_id from splash_screen_logo or product_images
    let logoFileId = null;

    if (primaryBatch.splash_screen_logo) {
      if (typeof primaryBatch.splash_screen_logo === "object") {
        logoFileId = primaryBatch.splash_screen_logo.file_id || primaryBatch.splash_screen_logo.id;
      } else if (typeof primaryBatch.splash_screen_logo === "string") {
        logoFileId = primaryBatch.splash_screen_logo;
      }
    }

    // Fallback: If no splash_screen_logo, look inside product_images array
    if (!logoFileId && primaryBatch.product_images && Array.isArray(primaryBatch.product_images) && primaryBatch.product_images.length > 0) {
      const firstImg = primaryBatch.product_images[0]?.file;
      if (typeof firstImg === "object") {
        logoFileId = firstImg.file_id || firstImg.id;
      } else if (typeof firstImg === "string") {
        logoFileId = firstImg;
      }
    }

    // 3. Format logo URL based on extracted ID or direct URL string
    let logoUrl = null;

    if (logoFileId) {
      if (typeof logoFileId === "string" && (logoFileId.startsWith("http://") || logoFileId.startsWith("https://") || logoFileId.startsWith("data:"))) {
        logoUrl = logoFileId;
      } else {
        logoUrl = `https://location-map-a89a.onrender.com/api/files/stream/${logoFileId}`;
      }
    }

    // Fallback default logo if no custom image exists
    if (!logoUrl) {
      logoUrl = "https://location-map-1.onrender.com/assets/logo.png";
    }

    res.json({
      success: true,
      qr_id: String(qr_id),
      client_name: clientName,
      splash_logo_url: logoUrl
    });

  } catch (err) {
    console.error("  [get_client_info] ERROR:", err.message);
    res.status(500).json({ error: "Failed to fetch client information", details: err.message });
  }
});

// ===== START SERVER FOR RENDER =====
app.listen(PORT, () => {
  console.log(`✓ QR Manager Server running on port ${PORT}`);
});
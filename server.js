// =====================================================================
//  ServiVant Monitor — servidor (Render)
//  Version 2.2 - 07/12/2026
//    2.2: mando de la Torre (pc1): abrir sesion, cerrar sesion, reiniciar y
//         apagar desde la app, confirmado con la huella del movil (WebAuthn,
//         verificado aqui con crypto, sin librerias). La orden la recoge el
//         Agente PC Monitor de la Torre (corre como SISTEMA desde el arranque,
//         tambien con la pantalla de contraseña). El agente da la señal de la
//         Torre aunque no haya sesion y dice si hay sesion abierta. La huella
//         registrada la guarda tambien el agente: si Render se reinicia, se
//         la vuelve a pasar.
//    2.1: apartado Servidores nuevo (híbrido aprobado 07/12/2026):
//         - cada servidor manda sus webs (las que viven en él) con su última
//           copia y 2 cifras; Render mira cada web desde Internet (cada 60 s)
//         - versiones con color: verde al día, amarillo actualización,
//           rojo grave (actualización de seguridad de Debian)
//         - raya de la tarjeta con el color del peor estado
//    2.0: pantalla nueva por apartados (PC, Servidores, n8n, Vanty).
//         - /heartbeat y /status siguen igual (los PC con el monitor viejo
//           siguen saliendo encendidos/apagados).
//         - /informe: los equipos mandan su detalle (uso, versiones, lineas).
//           Solo se acepta con la clave MONITOR_CLAVE (variable de Render).
//         - /estado: lo que pinta la app nueva.
//         - Vanty: Render pregunta a Evolution si esta conectado y saca los
//           ultimos mensajes (clave EVOLUTION_APIKEY, variable de Render).
//         - n8n: Render mira la ultima version publicada (npm) y la compara
//           con la que mandan Elestio y el rescate.
// =====================================================================
const express = require("express");
const cors = require("cors");
const path = require("path");
const https = require("https");
const http = require("http");
const crypto = require("crypto");
const app = express();

app.use(cors());
app.use(express.json({ limit: "256kb" }));
app.use(express.static(path.join(__dirname, "public")));

// =============================================
//  PCs CONOCIDOS (los ids no cambian: los usan los monitores de cada PC)
// =============================================
const KNOWN_DEVICES = [
  { id: "pc1", name: "ServiVant_Torre", corto: "Torre" },
  { id: "pc2", name: "SER-02", corto: "SER-02" },
  { id: "pc3", name: "SER-03", corto: "SER-03" },
];

// =============================================
//  SCRIPTS CONOCIDOS (aparecen dentro del PC)
// =============================================
const KNOWN_SCRIPTS = [
  { id: "ahk-pc3", name: "AHK Vigilar Diseños", parent: "pc3" },
];

// =============================================
//  SERVICIOS EN LA NUBE (tarjeta independiente)
//  Se comprueban en tiempo real haciendo una petición
// =============================================
const EVOLUTION_URL = process.env.EVOLUTION_URL || "https://evolution-api-production-f8587.up.railway.app";
const CLOUD_SERVICES = [
  {
    id: "vanty",
    name: "WhatsApp | Vanty",
    url: EVOLUTION_URL,
  },
];

// =============================================
//  APARTADOS NUEVOS
// =============================================
const SERVIDORES = [
  { id: "casa", nombre: "Servidor Casa", icono: "casa" },
  { id: "vps", nombre: "VPS Hostinet", icono: "vps" },
];
const N8N = [
  { id: "elestio", nombre: "n8n Elestio", icono: "n8n" },
  { id: "rescate", nombre: "Rescate SER-03", icono: "escudo" },
];
const URL_ELESTIO = process.env.ELESTIO_URL || "https://n8n-servivant-group-u71365.vm.elestio.app/healthz";

const TIMEOUT_MS = 3 * 60 * 1000;        // PC: sin señal en 3 min = apagado
const TIMEOUT_INFORME_MS = 5 * 60 * 1000; // servidores y rescate: sin informe en 5 min = sin datos

const lastSeen = {};
const informes = {}; // id -> { ts, datos }

// Heartbeat de PCs y scripts locales (igual que siempre)
app.post("/heartbeat", (req, res) => {
  let { id } = req.body || {};
  if (!id) return res.status(400).json({ error: "Falta el id" });
  id = String(id).toLowerCase();
  lastSeen[id] = Date.now();
  res.json({ ok: true });
});

// Informe con detalle: solo con la clave
function claveOk(req) {
  const clave = process.env.MONITOR_CLAVE || "";
  const dada = String(req.get("X-Monitor-Clave") || "");
  if (!clave || dada.length !== clave.length) return false;
  return crypto.timingSafeEqual(Buffer.from(dada), Buffer.from(clave));
}

app.post("/informe", (req, res) => {
  if (!claveOk(req)) return res.status(403).json({ error: "clave" });
  const lista = Array.isArray(req.body) ? req.body : [req.body];
  const vistos = [];
  for (const it of lista) {
    if (!it || !it.id || typeof it.datos !== "object") continue;
    const id = String(it.id).toLowerCase().slice(0, 40);
    informes[id] = { ts: Date.now(), datos: it.datos };
    lastSeen[id] = Date.now();
    vistos.push(id);
  }
  if (!vistos.length) return res.status(400).json({ error: "sin datos" });
  res.json({ ok: true, ids: vistos });
});

// Petición sencilla (sin dependencias). Devuelve { status, body } o null.
function pedir(url, { method = "GET", headers = {}, body = null, timeout = 8000 } = {}) {
  return new Promise((resolve) => {
    try {
      const u = new URL(url);
      const lib = u.protocol === "https:" ? https : http;
      const req = lib.request(u, { method, headers, timeout }, (r) => {
        let data = "";
        r.setEncoding("utf8");
        r.on("data", (c) => { if (data.length < 2000000) data += c; });
        r.on("end", () => resolve({ status: r.statusCode, body: data }));
      });
      req.on("error", () => resolve(null));
      req.on("timeout", () => { req.destroy(); resolve(null); });
      if (body) req.write(body);
      req.end();
    } catch {
      resolve(null);
    }
  });
}

// Comprueba si un servicio en la nube responde
async function comprobarServicio(url) {
  const r = await pedir(url, { timeout: 8000 });
  // Cualquier respuesta (incluso 401/404) significa que el servicio está vivo
  return !!(r && r.status > 0);
}

// =============================================
//  /status: formato antiguo (se mantiene por compatibilidad)
// =============================================
app.get("/status", async (req, res) => {
  const now = Date.now();

  // PCs con sus scripts
  const devices = KNOWN_DEVICES.map((d) => {
    const ts = lastSeen[d.id.toLowerCase()] || 0;
    const scripts = KNOWN_SCRIPTS
      .filter((s) => s.parent.toLowerCase() === d.id.toLowerCase())
      .map((s) => {
        const sts = lastSeen[s.id.toLowerCase()] || 0;
        return {
          id: s.id,
          name: s.name,
          online: sts > 0 && now - sts < TIMEOUT_MS,
          lastSeen: sts,
        };
      });
    return {
      id: d.id,
      name: d.name,
      online: ts > 0 && now - ts < TIMEOUT_MS,
      lastSeen: ts,
      ago: ts > 0 ? Math.floor((now - ts) / 1000) : null,
      scripts: scripts,
      type: "pc",
    };
  });

  // Servicios en la nube (comprobados en tiempo real)
  const cloud = await Promise.all(
    CLOUD_SERVICES.map(async (s) => {
      const online = await comprobarServicio(s.url);
      if (online) lastSeen[s.id] = now;
      const ts = lastSeen[s.id] || 0;
      return {
        id: s.id,
        name: s.name,
        online: online,
        lastSeen: ts,
        ago: online ? 0 : (ts > 0 ? Math.floor((now - ts) / 1000) : null),
        scripts: [],
        type: "cloud",
      };
    })
  );

  res.json([...devices, ...cloud]);
});

// =============================================
//  Utilidades del estado nuevo
// =============================================
function compararVersiones(a, b) {
  const pa = String(a || "").replace(/^v/, "").split(/[.\-+]/).map((x) => parseInt(x, 10) || 0);
  const pb = String(b || "").replace(/^v/, "").split(/[.\-+]/).map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d > 0 ? 1 : -1;
  }
  return 0;
}

// Última versión publicada de n8n (npm, etiqueta «latest»), cada hora
let n8nUltima = { v: "", ts: 0 };
async function ultimaN8n() {
  if (Date.now() - n8nUltima.ts < 60 * 60 * 1000 && n8nUltima.v) return n8nUltima.v;
  const r = await pedir("https://registry.npmjs.org/n8n/latest", { timeout: 8000 });
  try {
    const v = JSON.parse(r.body).version;
    if (v) n8nUltima = { v, ts: Date.now() };
  } catch { /* se queda la anterior */ }
  return n8nUltima.v;
}

// Limpia lo que manda un equipo: solo los campos que pinta la app
function limpiar(datos) {
  const d = datos || {};
  const txt = (x, n = 120) => String(x == null ? "" : x).slice(0, n);
  return {
    desde: Number(d.desde) || 0,
    resumen: txt(d.resumen, 60),
    barras: (Array.isArray(d.barras) ? d.barras : []).slice(0, 8).map((b) => ({
      k: txt(b.k, 30), pct: Math.max(0, Math.min(100, Math.round(Number(b.pct) || 0))),
    })),
    lineas: (Array.isArray(d.lineas) ? d.lineas : []).slice(0, 20).map((l) => ({
      k: txt(l.k, 40), v: txt(l.v, 60), ok: l.ok === true ? true : l.ok === false ? false : null,
    })),
    versiones: (Array.isArray(d.versiones) ? d.versiones : []).slice(0, 24).map((v) => ({
      k: txt(v.k, 30), v: txt(v.v, 30), nueva: v.nueva ? txt(v.nueva, 30) : "", grave: v.grave === true,
    })),
    papel: txt(d.papel, 20),
    webs: (Array.isArray(d.webs) ? d.webs : []).slice(0, 20).map((w) => ({
      d: txt(w.d, 60).toLowerCase(), copia: Number(w.copia) || 0, copiaOk: w.copiaOk === true ? true : w.copiaOk === false ? false : null,
    })).filter((w) => /^[a-z0-9.-]+\.[a-z]{2,}$/.test(w.d)),
    cifras: (Array.isArray(d.cifras) ? d.cifras : []).slice(0, 3).map((c) => ({
      v: txt(c.v, 16), k: txt(c.k, 24), ok: c.ok === true ? true : c.ok === false ? false : null,
    })),
  };
}

// Cada web vista desde Internet (como un visitante), cada 60 s como mucho
const webCache = {}; // dominio -> { ts, ms, codigo }
async function mirarWeb(d) {
  const c = webCache[d];
  if (c && Date.now() - c.ts < 60 * 1000) return c;
  const t0 = Date.now();
  const r = await pedir("https://" + d + "/", { timeout: 10000, headers: { "User-Agent": "Mozilla/5.0 (ServiVant Monitor)" } });
  const res = { ts: Date.now(), ms: r ? Date.now() - t0 : 0, codigo: r ? r.status : 0 };
  webCache[d] = res;
  return res;
}
function estadoWeb(m) {
  if (!m || !m.codigo) return { txt: "No responde", ok: false };
  if (m.codigo >= 200 && m.codigo < 400) return { txt: (m.ms / 1000).toFixed(1).replace(".", ",") + " s", ok: true };
  if (m.codigo === 503) return { txt: "Mantenimiento", ok: null };
  return { txt: "Error " + m.codigo, ok: false };
}

function minis(det) {
  const m = det.lineas.filter((l) => l.ok !== null).map((l) => (l.ok ? "ok" : "mal"));
  if (det.versiones.some((v) => v.nueva)) m.push("aviso");
  return m.slice(0, 8);
}

// Resumen de versiones para la tarjeta del servidor
function resumenVersiones(det) {
  const graves = det.versiones.filter((v) => v.grave).length;
  const nuevas = det.versiones.filter((v) => v.nueva && !v.grave).length;
  if (!graves && !nuevas) return { txt: "✓ versiones al día", clase: "ok" };
  const p = [];
  if (nuevas) p.push(nuevas === 1 ? "1 actualización" : nuevas + " actualizaciones");
  if (graves) p.push(graves === 1 ? "1 grave" : graves + " graves");
  return { txt: p.join(" · "), clase: graves ? "ko" : "am" };
}

function nuevasTxt(det) {
  const n = det.versiones.filter((v) => v.nueva).length;
  return n ? (n === 1 ? "1 versión nueva" : n + " versiones nuevas") : "";
}

// =============================================
//  Vanty: Evolution (estado + últimos mensajes), cada 60 s como mucho
// =============================================
let vantyCache = { ts: 0, datos: null };

function enmascarar(jid) {
  const num = String(jid || "").split("@")[0].replace(/\D/g, "");
  if (num.length < 6) return "número oculto";
  const pais = num.length > 9 ? num.slice(0, num.length - 9) : "";
  const resto = num.slice(-9);
  return (pais ? "+" + pais + " " : "") + resto[0] + "•• ••• " + resto.slice(-3);
}

function listaMensajes(cuerpo) {
  let j;
  try { j = JSON.parse(cuerpo); } catch { return []; }
  if (Array.isArray(j)) return j;
  if (j && j.messages && Array.isArray(j.messages.records)) return j.messages.records;
  if (j && Array.isArray(j.messages)) return j.messages;
  if (j && Array.isArray(j.records)) return j.records;
  return [];
}

async function estadoVanty() {
  if (Date.now() - vantyCache.ts < 60 * 1000 && vantyCache.datos) return vantyCache.datos;
  const key = process.env.EVOLUTION_APIKEY || "";
  const res = { responde: false, conectado: null, estado: "", mensajes: [], error: "" };
  const raiz = await pedir(EVOLUTION_URL, { timeout: 8000 });
  res.responde = !!(raiz && raiz.status > 0);
  if (!key) {
    res.error = "falta la clave de Evolution en Render";
  } else if (res.responde) {
    const H = { apikey: key, "Content-Type": "application/json" };
    let inst = process.env.EVOLUTION_INSTANCIA || "";
    if (!inst) {
      const r = await pedir(EVOLUTION_URL + "/instance/fetchInstances", { headers: H });
      try {
        const l = JSON.parse(r.body);
        const p = Array.isArray(l) ? l[0] : null;
        inst = p ? (p.name || (p.instance && p.instance.instanceName) || "") : "";
      } catch { /* sin instancia */ }
    }
    if (!inst) {
      res.error = "no encuentro la instancia de Evolution";
    } else {
      const c = await pedir(EVOLUTION_URL + "/instance/connectionState/" + encodeURIComponent(inst), { headers: H });
      try {
        const j = JSON.parse(c.body);
        res.estado = (j.instance && j.instance.state) || j.state || "";
        res.conectado = res.estado === "open";
      } catch { res.error = "Evolution no contesta al estado (" + (c ? c.status : "sin respuesta") + ")"; }
      const m = await pedir(EVOLUTION_URL + "/chat/findMessages/" + encodeURIComponent(inst), {
        method: "POST", headers: H, body: JSON.stringify({ where: {}, page: 1, offset: 40 }), timeout: 12000,
      });
      const lista = m && m.status < 300 ? listaMensajes(m.body) : [];
      res.mensajes = lista
        .filter((x) => x && x.key && x.key.remoteJid && !/@g\.us$|@broadcast$|@newsletter$/.test(x.key.remoteJid))
        .map((x) => {
          const jid = /@lid$/.test(x.key.remoteJid) ? (x.key.remoteJidAlt || x.key.senderPn || "") : x.key.remoteJid;
          let ts = Number(x.messageTimestamp) || 0;
          if (ts && ts < 1e12) ts *= 1000;
          return { ts, enviado: !!x.key.fromMe, numero: jid ? enmascarar(jid) : "número oculto" };
        })
        .filter((x) => x.ts)
        .sort((a, b) => b.ts - a.ts)
        .slice(0, 4);
    }
  }
  vantyCache = { ts: Date.now(), datos: res };
  return res;
}

// =============================================
//  /estado: lo que pinta la app nueva
// =============================================
// =============================================
//  MANDO DE LA TORRE (2.2)
//  App -> (huella) -> Render guarda la orden -> el agente de la Torre
//  la recoge cada pocos segundos, la hace y devuelve el resultado.
// =============================================
const MANDO_PCS = ["pc1"];                       // solo la Torre
const ACCIONES = {
  abrir: "Abrir sesión", cerrar: "Cerrar sesión", reiniciar: "Reiniciar", apagar: "Apagar",
};
const RETO_MS = 2 * 60 * 1000;                   // un reto vale 2 min
const RECOGER_MS = 60 * 1000;                    // si el agente no la recoge en 60 s, falla
const AGENTE_MS = 30 * 1000;                     // agente sin dar señal en 30 s = no está
let huella = null;                               // { id, spki, alg } (base64url)
const retos = new Map();                         // reto -> { tipo, pc, accion, ts }
const ordenes = {};                              // pc -> { id, accion, ts, estado, detalle, fin }
const agentes = {};                              // pc -> { ts, sesion }

const b64u = (buf) => Buffer.from(buf).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const deB64u = (s) => Buffer.from(String(s || "").replace(/-/g, "+").replace(/_/g, "/"), "base64");
const sha256 = (b) => crypto.createHash("sha256").update(b).digest();
const huellaId = () => (huella ? sha256(huella.id + "|" + huella.spki).toString("hex").slice(0, 16) : "");

function igualSeguro(a, b) {
  a = String(a || ""); b = String(b || "");
  if (!a || a.length !== b.length) return false;
  return crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
}
function origenDe(req) { return String(req.get("x-forwarded-proto") || req.protocol).split(",")[0].trim() + "://" + req.get("host"); }
function rpDe(req) { return String(req.get("host") || "").split(":")[0]; }
function nuevoReto(datos) {
  const ahora = Date.now();
  for (const [k, v] of retos) if (ahora - v.ts > RETO_MS) retos.delete(k);
  const r = b64u(crypto.randomBytes(32));
  retos.set(r, { ...datos, ts: ahora });
  return r;
}
// Comprueba clientDataJSON: tipo, reto (y lo gasta), origen
function leerClientData(req, cdB64, tipo) {
  let cd;
  try { cd = JSON.parse(deB64u(cdB64).toString("utf8")); } catch (e) { return { error: "datos de la huella ilegibles" }; }
  if (cd.type !== tipo) return { error: "tipo de huella incorrecto" };
  const r = retos.get(cd.challenge);
  if (!r || Date.now() - r.ts > RETO_MS) return { error: "la confirmación ha caducado, vuelve a pulsar" };
  retos.delete(cd.challenge);
  if (cd.origin !== origenDe(req)) return { error: "origen no permitido" };
  return { reto: r };
}

// --- Registrar la huella del móvil (una vez, con la clave del monitor)
app.post("/mando/registro/inicio", (req, res) => {
  if (!igualSeguro((req.body || {}).clave, process.env.MONITOR_CLAVE)) return res.status(403).json({ error: "La clave no es correcta." });
  res.json({ reto: nuevoReto({ tipo: "registro" }), rpId: rpDe(req), usuario: b64u(crypto.randomBytes(16)) });
});
app.post("/mando/registro/fin", (req, res) => {
  const b = req.body || {};
  if (!igualSeguro(b.clave, process.env.MONITOR_CLAVE)) return res.status(403).json({ error: "La clave no es correcta." });
  const c = leerClientData(req, b.clientDataJSON, "webauthn.create");
  if (c.error) return res.status(400).json({ error: c.error });
  if (c.reto.tipo !== "registro") return res.status(400).json({ error: "reto equivocado" });
  const alg = Number(b.alg);
  if (![-7, -257].includes(alg)) return res.status(400).json({ error: "tipo de llave no admitido" });
  try { crypto.createPublicKey({ key: deB64u(b.spki), format: "der", type: "spki" }); }
  catch (e) { return res.status(400).json({ error: "llave pública ilegible" }); }
  huella = { id: String(b.id), spki: String(b.spki), alg };
  res.json({ ok: true });
});

// --- Pedir una orden: primero el reto, luego la orden firmada con la huella
app.post("/mando/reto", (req, res) => {
  const { pc, accion } = req.body || {};
  if (!MANDO_PCS.includes(pc) || !ACCIONES[accion]) return res.status(400).json({ error: "orden no válida" });
  if (!huella) return res.json({ sinHuella: true });
  res.json({ reto: nuevoReto({ tipo: "orden", pc, accion }), credId: huella.id, rpId: rpDe(req) });
});
app.post("/mando/orden", (req, res) => {
  const b = req.body || {};
  if (!huella) return res.status(400).json({ error: "No hay huella registrada." });
  if (b.id !== huella.id) return res.status(403).json({ error: "Esa huella no es la registrada." });
  const c = leerClientData(req, b.clientDataJSON, "webauthn.get");
  if (c.error) return res.status(400).json({ error: c.error });
  const { pc, accion } = c.reto;
  if (c.reto.tipo !== "orden" || pc !== b.pc || accion !== b.accion) return res.status(400).json({ error: "reto equivocado" });
  const auth = deB64u(b.authenticatorData);
  if (auth.length < 37) return res.status(400).json({ error: "datos de la huella incompletos" });
  if (!auth.subarray(0, 32).equals(sha256(rpDe(req)))) return res.status(400).json({ error: "la huella no es de esta app" });
  const flags = auth[32];
  if (!(flags & 0x01) || !(flags & 0x04)) return res.status(403).json({ error: "falta confirmar con la huella" });
  const firmado = Buffer.concat([auth, sha256(deB64u(b.clientDataJSON))]);
  let valida = false;
  try {
    valida = crypto.verify("sha256", firmado, { key: deB64u(huella.spki), format: "der", type: "spki" }, deB64u(b.signature));
  } catch (e) { valida = false; }
  if (!valida) return res.status(403).json({ error: "La firma de la huella no cuadra." });
  const o = ordenes[pc];
  if (o && (o.estado === "pendiente" || o.estado === "en curso")) return res.status(409).json({ error: "Ya hay una orden en marcha." });
  ordenes[pc] = { id: b64u(crypto.randomBytes(9)), accion, ts: Date.now(), estado: "pendiente", detalle: "", fin: 0 };
  res.json({ ok: true });
});

// --- El agente de la Torre: señal, sesión y recogida de órdenes (con la clave)
app.post("/mando/agente", (req, res) => {
  if (!claveOk(req)) return res.status(403).json({ error: "clave" });
  const b = req.body || {};
  const pc = String(b.pc || "").toLowerCase();
  if (!MANDO_PCS.includes(pc)) return res.status(400).json({ error: "pc" });
  const ahora = Date.now();
  agentes[pc] = { ts: ahora, sesion: String(b.sesion || "").slice(0, 80) };
  lastSeen[pc] = ahora;                          // la Torre está encendida aunque no haya sesión
  // La huella: si Render la ha perdido (reinicio), la trae el agente
  if (!huella && b.huella && b.huella.id && b.huella.spki) {
    try { crypto.createPublicKey({ key: deB64u(b.huella.spki), format: "der", type: "spki" }); huella = { id: String(b.huella.id), spki: String(b.huella.spki), alg: Number(b.huella.alg) }; } catch (e) {}
  }
  const r = { huellaId: huellaId() };
  if (huella && b.huellaId !== r.huellaId) r.huella = huella;   // el agente guarda la nueva
  if (!huella && !b.huella) r.necesitoHuella = true;
  const o = ordenes[pc];
  if (o && o.estado === "pendiente") {
    if (ahora - o.ts > RECOGER_MS) { o.estado = "error"; o.detalle = "La Torre no ha recogido la orden."; o.fin = ahora; }
    else { o.estado = "en curso"; r.orden = { id: o.id, accion: o.accion }; }
  }
  res.json(r);
});
app.post("/mando/resultado", (req, res) => {
  if (!claveOk(req)) return res.status(403).json({ error: "clave" });
  const b = req.body || {};
  const o = ordenes[String(b.pc || "").toLowerCase()];
  if (!o || o.id !== b.id) return res.status(404).json({ error: "orden" });
  o.estado = ["ok", "ya", "error"].includes(b.estado) ? b.estado : "error";
  o.detalle = String(b.detalle || "").slice(0, 300);
  o.fin = Date.now();
  res.json({ ok: true });
});

// Lo que la app necesita del mando de un PC (va dentro de /estado)
function mandoDe(pc, online) {
  const ahora = Date.now();
  const a = agentes[pc];
  const agente = !!(a && ahora - a.ts < AGENTE_MS);
  const o = ordenes[pc];
  if (o && o.estado === "pendiente" && ahora - o.ts > RECOGER_MS) { o.estado = "error"; o.detalle = "La Torre no ha recogido la orden."; o.fin = ahora; }
  if (o && o.estado === "en curso" && ahora - o.ts > 5 * 60 * 1000) { o.estado = "error"; o.detalle = "La Torre no ha dicho cómo ha ido."; o.fin = ahora; }
  const ver = o && (o.estado === "pendiente" || o.estado === "en curso" || ahora - o.fin < 3 * 60 * 1000);
  return {
    agente, online, huella: !!huella,
    sesion: agente ? a.sesion : null,
    orden: ver ? { accion: o.accion, nombre: ACCIONES[o.accion], estado: o.estado, detalle: o.detalle, ts: o.ts, fin: o.fin } : null,
  };
}

app.get("/estado", async (req, res) => {
  const now = Date.now();
  const fresco = (id, ms) => informes[id] && now - informes[id].ts < ms;

  // ---- PC
  const pcs = KNOWN_DEVICES.map((d) => {
    const ts = lastSeen[d.id] || 0;
    const online = ts > 0 && now - ts < TIMEOUT_MS;
    const det = limpiar(fresco(d.id, TIMEOUT_MS) ? informes[d.id].datos : null);
    KNOWN_SCRIPTS.filter((s) => s.parent === d.id).forEach((s) => {
      const sts = lastSeen[s.id] || 0;
      const sOn = sts > 0 && now - sts < TIMEOUT_MS;
      det.lineas.unshift({ k: s.name, v: sOn ? "En marcha" : "Parado", ok: online ? sOn : null });
    });
    const it = {
      id: d.id, nombre: d.corto, icono: "pc",
      estado: online ? "on" : "off",
      etiqueta: online ? "Encendido" : "Apagado",
      ts, vis: "", mini: online ? minis(det) : [],
      sinDatos: online && !fresco(d.id, TIMEOUT_MS),
      detalle: det,
    };
    // 2.2: mando de la Torre. Con la pantalla de contraseña no hay monitor
    // (arranca al iniciar sesión): la señal la da el agente.
    if (MANDO_PCS.includes(d.id)) {
      it.mando = mandoDe(d.id, online);
      if (it.mando.agente) {
        det.lineas.unshift({ k: "Sesión", v: it.mando.sesion || "Pantalla de contraseña", ok: it.mando.sesion ? true : null });
        if (!it.mando.sesion) it.sinDatos = false;
      }
    }
    return it;
  });

  // ---- Servidores
  const servidores = await Promise.all(SERVIDORES.map(async (s) => {
    const ok = fresco(s.id, TIMEOUT_INFORME_MS);
    const det = limpiar(ok ? informes[s.id].datos : null);
    const malas = det.lineas.some((l) => l.ok === false);
    // Sus webs, vistas desde Internet
    const vistas = await Promise.all(det.webs.map((w) => mirarWeb(w.d)));
    det.webs = det.webs.map((w, i) => {
      const e = estadoWeb(vistas[i]);
      return { d: w.d, fuera: e.txt, fueraOk: e.ok, copia: w.copia, copiaOk: w.copiaOk };
    });
    const websMal = det.webs.some((w) => w.fueraOk === false || w.copiaOk === false);
    const websBien = det.webs.filter((w) => w.fueraOk !== false).length;
    if (ok) det.cifras.unshift({ v: String(websBien), k: websBien === 1 ? "web bien" : "webs bien", ok: websBien === det.webs.length });
    const rv = resumenVersiones(det);
    const graves = det.versiones.some((v) => v.grave);
    const nuevas = det.versiones.some((v) => v.nueva);
    // Raya de arriba: el peor estado. Piloto: si el servidor funciona.
    const raya = !ok ? "r" : (graves || malas || websMal) ? "r" : nuevas ? "y" : "";
    return {
      id: s.id, nombre: s.nombre, icono: s.icono,
      estado: ok ? "on" : "off",
      etiqueta: ok ? (det.papel || "Encendido") : "Sin señal",
      raya,
      ts: informes[s.id] ? informes[s.id].ts : 0,
      vis: ok ? rv.txt : "",
      visClase: ok ? rv.clase : "",
      mini: [],
      sinDatos: !ok,
      detalle: det,
    };
  }));

  // ---- n8n
  const ultima = await ultimaN8n();
  const elestioVivo = await comprobarServicio(URL_ELESTIO);
  const ponerUltima = (det) => det.versiones.forEach((v) => {
    if (v.k.toLowerCase() === "n8n" && ultima && compararVersiones(ultima, v.v) > 0) v.nueva = ultima;
  });
  const n8n = N8N.map((s) => {
    const ok = fresco(s.id, TIMEOUT_INFORME_MS);
    const det = limpiar(ok ? informes[s.id].datos : null);
    ponerUltima(det);
    let estado, etiqueta;
    if (s.id === "elestio") {
      estado = elestioVivo ? "on" : "off";
      etiqueta = elestioVivo ? "Principal" : "No responde";
      det.lineas.unshift({ k: "Responde", v: elestioVivo ? "Sí" : "No", ok: elestioVivo });
    } else {
      const activo = det.resumen && /activo/i.test(det.resumen);
      estado = ok ? (det.lineas.some((l) => l.ok === false) ? "warn" : "on") : "off";
      etiqueta = ok ? (activo ? "Activo" : "En reserva") : "Sin señal";
    }
    return {
      id: s.id, nombre: s.nombre, icono: s.icono, estado, etiqueta,
      ts: informes[s.id] ? informes[s.id].ts : 0,
      vis: ok ? (nuevasTxt(det) || det.resumen || "versiones al día") : (s.id === "elestio" ? "sin detalle" : ""),
      visClase: ok && nuevasTxt(det) ? "am" : "",
      mini: ok ? minis(det) : [],
      sinDatos: !ok,
      detalle: det,
    };
  });
  // Misma versión de n8n en el rescate que en Elestio
  const vE = (n8n[0].detalle.versiones.find((v) => v.k.toLowerCase() === "n8n") || {}).v;
  const vR = (n8n[1].detalle.versiones.find((v) => v.k.toLowerCase() === "n8n") || {}).v;
  if (vE && vR) {
    const igual = compararVersiones(vE, vR) === 0;
    n8n[0].detalle.lineas.push({ k: "Rescate SER-03", v: igual ? "Misma versión de n8n" : "Rescate en " + vR, ok: igual });
    n8n[1].detalle.lineas.push({ k: "Elestio", v: igual ? "Misma versión de n8n" : "Elestio en " + vE, ok: igual });
    if (!igual) n8n[1].mini.push("mal");
  }

  // ---- Vanty
  const v = await estadoVanty();
  const vantyOk = v.responde && v.conectado !== false;
  const ultimo = v.mensajes[0];
  const vanty = {
    id: "vanty", nombre: "Vanty · WhatsApp", icono: "whatsapp",
    estado: vantyOk ? (v.conectado ? "on" : "warn") : "off",
    etiqueta: !v.responde ? "Sin respuesta" : v.conectado === false ? "Desconectado" : v.conectado ? "Funcionando" : "Responde",
    ts: ultimo ? ultimo.ts : 0,
    vis: ultimo ? "último" : "",
    detalle: {
      lineas: [{
        k: "Evolution API",
        v: !v.responde ? "No responde" : v.conectado ? "Conectado y funcionando" : v.conectado === false ? "Desconectado (" + v.estado + ")" : (v.error || "Responde"),
        ok: v.responde ? (v.conectado === null ? null : v.conectado) : false,
      }],
      mensajes: v.mensajes,
    },
  };

  res.json({
    hora: now,
    grupos: [
      { id: "pc", titulo: "PC", items: pcs },
      { id: "servidores", titulo: "Servidores", items: servidores },
      { id: "n8n", titulo: "n8n", items: n8n },
      { id: "vanty", titulo: "Vanty", items: [vanty] },
    ],
  });
});

app.get("*", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Servidor escuchando en puerto ${PORT}`));

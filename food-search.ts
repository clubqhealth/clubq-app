// ClubQ food search. Uses FatSecret (UK market) when FATSECRET_ID and FATSECRET_SECRET are set,
// otherwise Open Food Facts filtered to the United Kingdom. Called by the app with {q} or {barcode}.
// Deploy as "food-search" with JWT verification ON (the app sends the signed-in user's token).
// v1.1 (1 Jan 2027): results are cached in the food_cache table for 14 days; free-text search goes to
// Open Food Facts' Search-a-licious service first and the legacy search.pl second; non-JSON answers
// (their rate-limit page) are treated as failures instead of crashing; a proper User-Agent is sent.
import { createClient } from "npm:@supabase/supabase-js@2.45.4";
/* Settings live in the app_config table (service role only) so they can be set from the SQL editor; env secrets still override. */
const _sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
let _cfg: Record<string, string> | null = null;
async function cfg(key: string, fallback = ""): Promise<string> {
  const env = Deno.env.get(key); if (env) return env;
  if (!_cfg) { const { data } = await _sb.from("app_config").select("key,value"); _cfg = {}; (data || []).forEach((r: any) => { _cfg![r.key] = r.value; }); }
  return _cfg[key] ?? fallback;
}
let FS_ID = "", FS_SECRET = "", FS_REGION = "GB";
const OFF = "https://world.openfoodfacts.org";
const SAL = "https://search.openfoodfacts.org";
const UA = "ClubQ-Training/1.1 (https://clubqhealth.com)";
const FIELDS = "code,product_name,product_name_en,brands,nutriments,serving_size,serving_quantity";
const TTL_MS = 14 * 864e5;
let fsToken: { t: string; exp: number } | null = null;

const cors = { "access-control-allow-origin": "*", "access-control-allow-headers": "authorization, x-client-info, apikey, content-type" };
const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { ...cors, "content-type": "application/json" } });

async function getJson(url: string, headers: Record<string, string> = {}) {
  const r = await fetch(url, { headers: { "user-agent": UA, accept: "application/json", ...headers } });
  const ct = r.headers.get("content-type") || ""; const txt = await r.text();
  if (!r.ok || !/json/i.test(ct)) throw new Error(`${new URL(url).host} answered ${r.status}: ${txt.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 160)}`);
  return JSON.parse(txt);
}

async function cacheGet(key: string) {
  try { const { data } = await _sb.from("food_cache").select("foods,source,created_at").eq("key", key).maybeSingle(); if (data && Date.now() - new Date(data.created_at).getTime() < TTL_MS) return data; } catch (_) { /* cache is optional */ }
  return null;
}
async function cachePut(key: string, foods: any[], source: string) {
  try { await _sb.from("food_cache").upsert({ key, foods, source, created_at: new Date().toISOString() }); } catch (_) { /* cache is optional */ }
}

async function fsAuth() {
  if (fsToken && fsToken.exp > Date.now() + 60_000) return fsToken.t;
  const r = await fetch("https://oauth.fatsecret.com/connect/token", { method: "POST", headers: { authorization: "Basic " + btoa(`${FS_ID}:${FS_SECRET}`), "content-type": "application/x-www-form-urlencoded" }, body: "grant_type=client_credentials&scope=basic barcode" });
  if (!r.ok) throw new Error("fatsecret auth " + r.status);
  const j = await r.json(); fsToken = { t: j.access_token, exp: Date.now() + (j.expires_in || 3600) * 1000 }; return fsToken.t;
}
function fsParse(f: any) {
  // food_description looks like "Per 100g - Calories: 97kcal | Fat: 5.00g | Carbs: 3.80g | Protein: 5.60g"
  const d = String(f.food_description || ""); const m = /Per (.+?) - Calories: ([\d.]+)kcal.*?Protein: ([\d.]+)g/.exec(d);
  const per = m ? m[1] : "serving"; const kcal = m ? +m[2] : null; const pro = m ? +m[3] : null; const is100 = /^100\s?g$/i.test(per);
  return { id: "fs_" + f.food_id, name: f.food_name, brand: f.brand_name || "", serving: is100 ? "" : per, servingG: null, kcal, pro, per: is100 ? "100g" : "serving", barcode: "", source: "fatsecret", uses: 0 };
}
async function fsSearch(q: string) {
  const t = await fsAuth();
  const j = await getJson(`https://platform.fatsecret.com/rest/foods/search/v1?search_expression=${encodeURIComponent(q)}&max_results=20&region=${FS_REGION}&format=json`, { authorization: "Bearer " + t });
  const list = j?.foods?.food; const arr = Array.isArray(list) ? list : list ? [list] : [];
  return arr.map(fsParse).filter((x: any) => x.kcal != null);
}
async function fsBarcode(code: string) {
  const t = await fsAuth();
  const j = await getJson(`https://platform.fatsecret.com/rest/food/barcode/find-by-id/v1?barcode=${encodeURIComponent(code.padStart(13, "0"))}&region=${FS_REGION}&format=json`, { authorization: "Bearer " + t });
  const id = j?.food_id?.value; if (!id || id === "0") return [];
  const f = (await getJson(`https://platform.fatsecret.com/rest/food/v4?food_id=${id}&region=${FS_REGION}&format=json`, { authorization: "Bearer " + t }))?.food; if (!f) return [];
  const servings = f.servings?.serving; const s = Array.isArray(servings) ? servings[0] : servings; if (!s) return [];
  const per100 = /100\s?g/i.test(s.serving_description || "") || (+s.metric_serving_amount === 100 && s.metric_serving_unit === "g");
  return [{ id: "fs_" + f.food_id, name: f.food_name, brand: f.brand_name || "", serving: per100 ? "" : s.serving_description, servingG: s.metric_serving_unit === "g" ? +s.metric_serving_amount : null, kcal: +s.calories, pro: +s.protein, per: per100 ? "100g" : "serving", barcode: code, source: "fatsecret", uses: 0 }];
}
function offToFood(p: any) {
  const n = p.nutriments || {}; const kcal = n["energy-kcal_100g"] ?? (n["energy_100g"] ? n["energy_100g"] / 4.184 : null); const pro = n["proteins_100g"];
  const b0 = Array.isArray(p.brands) ? p.brands[0] : String(p.brands || "").split(",")[0]; const brand = String(b0 || "").trim().replace(/^[a-z]{2}:/, "").replace(/-/g, " ").replace(/\b[a-z]/g, (c: string) => c.toUpperCase());
  return { id: "off_" + p.code, name: p.product_name || p.product_name_en || "Unnamed", brand, serving: p.serving_size || "", servingG: parseFloat(p.serving_quantity) || null, kcal: kcal == null ? null : +kcal, pro: pro == null ? null : +pro, per: "100g", barcode: p.code, source: "off", uses: 0 };
}
async function salSearch(q: string) {
  const j = await getJson(`${SAL}/search?q=${encodeURIComponent(q + ' countries:"en:united-kingdom"')}&page_size=20&langs=en&fields=${FIELDS}`);
  return (j.hits || j.products || []).map(offToFood).filter((x: any) => x.kcal != null);
}
async function offSearch(q: string) {
  const j = await getJson(`${OFF}/cgi/search.pl?search_terms=${encodeURIComponent(q)}&search_simple=1&action=process&json=1&page_size=20&tagtype_0=countries&tag_contains_0=contains&tag_0=united-kingdom&fields=${FIELDS}`);
  return (j.products || []).map(offToFood).filter((x: any) => x.kcal != null);
}
async function offBarcode(code: string) {
  const j = await getJson(`${OFF}/api/v2/product/${code}.json?fields=${FIELDS}`);
  if (j.status !== 1 || !j.product) return []; const f = offToFood(j.product); return f.kcal == null ? [] : [f];
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  let body: any = {}; try { body = await req.json(); } catch { /* empty */ }
  const q = String(body.q || "").trim().toLowerCase().replace(/\s+/g, " "); const barcode = String(body.barcode || "").replace(/\D/g, "");
  FS_ID = await cfg("FATSECRET_ID"); FS_SECRET = await cfg("FATSECRET_SECRET"); FS_REGION = await cfg("FATSECRET_REGION", "GB");
  const useFs = !!(FS_ID && FS_SECRET);
  const errors: string[] = [];
  if (barcode) {
    const hit = await cacheGet("bc:" + barcode); if (hit) return json({ foods: hit.foods, source: hit.source, cached: true });
    let foods: any[] = [];
    if (useFs) { try { foods = await fsBarcode(barcode); } catch (e: any) { errors.push(String(e?.message || e)); } }
    if (!foods.length) { try { foods = await offBarcode(barcode); } catch (e: any) { errors.push(String(e?.message || e)); } }
    const source = foods[0]?.source === "fatsecret" ? "FatSecret" : "Open Food Facts";
    if (foods.length) await cachePut("bc:" + barcode, foods, source);
    if (!foods.length && errors.length) return json({ error: "The food database is busy right now. Try again in a minute, or add it as your own food.", detail: errors, foods: [] }, 503);
    return json({ foods, source });
  }
  if (q.length < 2) return json({ foods: [], source: "" });
  const hit = await cacheGet("q:" + q); if (hit) return json({ foods: hit.foods, source: hit.source, cached: true });
  if (useFs) { try { const foods = await fsSearch(q); if (foods.length) { await cachePut("q:" + q, foods, "FatSecret"); return json({ foods, source: "FatSecret" }); } } catch (e: any) { errors.push(String(e?.message || e)); } }
  for (const fn of [salSearch, offSearch]) {
    try { const foods = await fn(q); if (foods.length) await cachePut("q:" + q, foods, "Open Food Facts"); return json({ foods, source: "Open Food Facts" }); }
    catch (e: any) { errors.push(String(e?.message || e)); }
  }
  return json({ error: "The food database is busy right now. Try again in a minute, or describe what you had.", detail: errors, foods: [] }, 503);
});

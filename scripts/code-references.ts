// Offline enrichment of one official provision from the public snapshot.
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { z } from "zod";

type Provision = { uid: string; label: string; date: string; text: string };
type Call = (name: string, args: Record<string, unknown>) => Promise<unknown>;
const call: Call = async (name, args) => {
  const token = process.env.MOULINEUSE_TOKEN;
  if (!token) throw new Error("Missing MOULINEUSE_TOKEN");
  const version = "2026-07-28";
  const response = await fetch("https://mcp.code4code.eu/mcp", {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(30000),
    headers: {
      Authorization: `Bearer ${token}`, Accept: "application/json, text/event-stream",
      "Content-Type": "application/json", "MCP-Protocol-Version": version,
      "Mcp-Method": "tools/call", "Mcp-Name": name,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: {
      name, arguments: args, _meta: {
        "io.modelcontextprotocol/clientCapabilities": {},
        "io.modelcontextprotocol/clientInfo": { name: "schuman-lex", version: "1" },
        "io.modelcontextprotocol/protocolVersion": version,
      },
    } }),
  });
  if (!response.ok) throw new Error(`${name}: HTTP ${response.status}`);
  const { result } = await response.json();
  if (!result || result.isError) throw new Error(`${name} unavailable`);
  return result.structuredContent ?? JSON.parse(result.content[0].text);
};

const view = z.object({
  source: z.object({ documentUid: z.string(), date: z.string(), articleId: z.string(), articleLabel: z.string(), versionId: z.string().min(1), sourceHash: z.string().regex(/^[0-9a-f]{64}$/) }),
  navigation: z.object({ blocks: z.array(z.object({ segments: z.array(z.object({ text: z.string() })) })),
    page: z.object({ complete: z.literal(true), start: z.literal(0), nextCursor: z.number().nullish() }) }),
});
const normalize = (text: string) => text.replace(/\s+/g, " ").trim();

// Only a directive on the same verified version establishes a proposed modification.
async function targets(p: Provision, invoke: Call) {
  const args = { chambre: "assemblee", documentUid: p.uid, article: p.label, date: p.date };
  const { source, navigation } = view.parse(await invoke("view_bill_article", args));
  const text = normalize(navigation.blocks.map(b => b.segments.map(s => s.text).join("")).join(" "));
  // Légiscope may include the exact heading that Schuman Lex stores separately.
  if (source.documentUid !== p.uid || source.date !== p.date || source.articleLabel !== p.label ||
      navigation.page?.nextCursor != null || (text !== normalize(p.text) && text !== normalize(`${p.label} ${p.text}`))) return [];
  const result = await invoke("view_bill_targets", { ...args, articleId: source.articleId, versionId: source.versionId, indexedOnly: true });
  const { targets } = z.object({ source: z.object({ versionId: z.literal(source.versionId), articleId: z.literal(source.articleId),
    sourceHash: z.literal(source.sourceHash), articleLabel: z.literal(p.label), documentUid: z.literal(p.uid), date: z.literal(p.date) }),
    targets: z.array(z.object({ id: z.string(), type: z.string(), directives: z.array(z.number().int().positive()) })) }).parse(result);
  return targets.filter(t => t.type === "article" && t.directives.length).map(t => ({ id: t.id, evidence: {
    versionId: source.versionId, articleId: source.articleId, sourceHash: source.sourceHash, directives: t.directives,
  } }));
}

export async function resolveReferences(p: Provision, invoke: Call) {
  const { uid, date, label, text } = p;
  const links = await invoke("add_links", { documentId: uid, format: "markdown", text, date, includeLinkDecisions: true });
  const { linkDecisions } = z.object({ linkDecisions: z.array(z.object({
    kind: z.string(), projection: z.object({ mode: z.string(), targetIds: z.array(z.string()).optional() }).nullish(),
  })) }).parse(links);
  const ids = new Set(linkDecisions.flatMap(({ kind, projection }) =>
    kind === "article" && projection?.mode === "etablie" && projection.targetIds?.length === 1
      ? projection.targetIds.filter(id => /^LEGIARTI\d+$/.test(id)) : []));
  const modified = await targets(p, invoke).catch(() => {
    console.warn("Légiscope unavailable: showing citations only");
    return [];
  });
  const references = [];
  for (const id of ids) {
    const result = await invoke("get_legifrance_article", { article: id, date });
    const { texte, versions } = z.object({ date: z.literal(date), texte: z.object({ nature: z.string(), titre: z.string() }),
      versions: z.array(z.object({ id: z.string(), num: z.string(), date_debut: z.string(), date_fin: z.string().nullable(), contenu: z.string() })),
    }).parse(result);
    const v = versions[0];
    if (texte.nature !== "CODE" || versions.length !== 1 || v.id !== id || !v.contenu.trim() ||
        v.date_debut > date || (v.date_fin && date >= v.date_fin)) continue;
    const evidence = modified.find(t => t.id === id)?.evidence;
    references.push({ id, code: texte.titre, number: v.num, start: v.date_debut, text: v.contenu.trim(), target: !!evidence, ...(evidence && { evidence }) });
  }
  return { uid, label, date, hash: createHash("sha256").update(text).digest("hex"), references };
}

async function main() {
  const db = new DatabaseSync("data/public/schuman-lex-public.db", { readOnly: true });
  const p = db.prepare(`SELECT d.uid, p.label, p.text, v.effective_date AS date FROM legal_provisions p
    JOIN document_versions v ON v.id=p.version_id JOIN legal_documents d ON d.id=v.document_id
    WHERE p.id=? AND d.source_id='an-opendata' AND v.is_demo=0`).get(Number(process.argv[2])) as Provision | undefined;
  db.close();
  if (!p || !/^\d{4}-\d{2}-\d{2}$/.test(p.date)) throw new Error("Expected a dated public AN provision ID");
  const file = "data/tricoteuses/code-references.json";
  const entries: Awaited<ReturnType<typeof resolveReferences>>[] = JSON.parse(readFileSync(file, "utf8"));
  const entry = await resolveReferences(p, call);
  if (!entry.references.length) throw new Error("No verified code references; snapshot unchanged");
  const others = entries.filter(e => e.uid !== entry.uid || e.label !== entry.label || e.hash !== entry.hash || e.date !== entry.date);
  writeFileSync(file, JSON.stringify([...others, entry], null, 2) + "\n");
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().catch(error => { console.error(error.message); process.exitCode = 1; });

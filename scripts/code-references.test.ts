import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { resolveReferences } from "./code-references";

const p = { uid: "PIONANR5L17B3456", date: "2026-11-10", label: "Article 1er", text: "L’article 371‑5 du code civil est ainsi modifié :" };
const id = "LEGIARTI000006426476";
const article = { id, num: "371-5", date_debut: "1997-01-01", date_fin: "2999-01-01", contenu: "Exemple" };
const source = { sourceHash: "a".repeat(64), documentUid: p.uid, date: p.date, versionId: "v1", articleId: "_TocArt1", articleLabel: p.label };
const replies: Record<string, unknown> = {
  add_links: { linkDecisions: [{ kind: "article", projection: { mode: "etablie", targetIds: [id] } }] },
  view_bill_article: { source, navigation: { page: { complete: true, start: 0 }, blocks: [{ segments: [{ text: `${p.label}\n${p.text}` }] }] } },
  view_bill_targets: { source, targets: [{ id, type: "article", directives: [1] }] },
  get_legifrance_article: { date: p.date, texte: { nature: "CODE", titre: "Code civil" }, versions: [article] },
};

test("public provision 4 reproduces the two archived directives of 371-5", async () => {
  // Minimal fields from the four MCP responses observed on 2027-01-01.
  const db = new DatabaseSync("data/public/schuman-lex-public.db", { readOnly: true });
  const row = db.prepare("SELECT text FROM legal_provisions WHERE id=4").get();
  db.close();
  assert.equal(typeof row?.text, "string");
  const provision = { ...p, text: String(row?.text) };
  const pin = { ...source, versionId: "14514651-527b-46e7-8d1c-e42602cdfa62", sourceHash: "cb91a585074d678f001cb387324c72c110df21f0f8c87cf31f5d69853350c317" };
  const entry = await resolveReferences(provision, async name => {
    if (name === "view_bill_article") return { source: pin, navigation: { page: {complete:true,start:0}, blocks:[{segments:[{text:"Article 1er\nL’"},{text:"article 371‑5 du code civil"},{text:provision.text.slice("L’article 371‑5 du code civil".length)}]}] } };
    if (name === "view_bill_targets") return { source: pin, targets: [{ id, type: "article", directives: [1,2] }] };
    if (name === "get_legifrance_article") return { date:p.date, texte:{nature:"CODE",titre:"Code civil"}, versions:[{...article, contenu:"L'enfant ne doit pas être séparé de ses frères et soeurs, sauf si cela n'est pas possible ou si son intérêt commande une autre solution. S'il y a lieu, le juge statue sur les relations personnelles entre les frères et soeurs."}] };
    return replies[name];
  });
  const entries = JSON.parse(readFileSync("data/tricoteuses/code-references.json", "utf8"));
  assert.deepEqual(entry, entries.find((item: {uid: string}) => item.uid === p.uid));
});

test("same version, date and directive required to flag a modification", async () => {
  const entry = await resolveReferences(p, async (name, args) => {
    if (name === "view_bill_targets") {
      assert.equal(args.versionId, "v1");
      assert.equal(args.articleId, source.articleId);
      assert.equal(args.indexedOnly, true);
    }
    return replies[name];
  });
  assert.equal(entry.references[0].target, true);
  const changed = await resolveReferences({ ...p, text: p.text + " autre" }, async name => replies[name]);
  assert.equal(changed.references[0].target, false);
  assert.notEqual(changed.hash, entry.hash);
});

test("a citation survives missing Légiscope coverage without becoming a target", async () => {
  const entry = await resolveReferences(p, async name => {
    if (name === "view_bill_targets") throw new Error("indexedOnly not supported");
    return replies[name];
  });
  assert.equal(entry.references[0].target, false);
});

test("a directive from a different edition is never attributed to this provision", async () => {
  const entry = await resolveReferences(p, async name => name === "view_bill_targets"
    ? { source: { ...source, versionId: "v2" }, targets: [{ id, type: "article", directives: [1] }] } : replies[name]);
  assert.equal(entry.references[0].target, false);
});

test("a mismatched source hash or incomplete page leaves only a citation", async () => {
  for (const mismatch of ["hash", "page"]) {
    const entry = await resolveReferences(p, async name => {
      if (mismatch === "hash" && name === "view_bill_targets") return { source: { ...source, sourceHash: "b".repeat(64) }, targets: [{id, type:"article", directives:[1]}] };
      if (mismatch === "page" && name === "view_bill_article") return { source, navigation: { page: {complete:false, start:0}, blocks:[{segments:[{text:p.text}]}] } };
      return replies[name];
    });
    assert.equal(entry.references[0].target, false);
    assert.equal(entry.references[0].evidence, undefined);
  }
});

test("ambiguous and expired versions are omitted", async () => {
  for (const versions of [[article, article], [{ ...article, date_fin: p.date }]]) {
    const entry = await resolveReferences(p, async name => name === "get_legifrance_article"
      ? { date: p.date, texte: { nature: "CODE", titre: "Code civil" }, versions } : replies[name]);
    assert.deepEqual(entry.references, []);
  }
});

import assert from "node:assert/strict";
import test from "node:test";
import { resolveReferences } from "./code-references";

const p = { uid: "PIONANR5L17B3456", date: "2026-11-10", label: "Article 1er", text: "L’article 371‑5 du code civil est ainsi modifié :" };
const id = "LEGIARTI000006426476";
const article = { id, num: "371-5", date_debut: "1997-01-01", date_fin: "2999-01-01", contenu: "Exemple" };
const source = { documentUid: p.uid, date: p.date, versionId: "v1", articleId: "_TocArt1", articleLabel: p.label };
const replies: Record<string, unknown> = {
  add_links: { linkDecisions: [{ kind: "article", projection: { mode: "etablie", targetIds: [id] } }] },
  view_bill_article: { source, navigation: { blocks: [{ segments: [{ text: `${p.label}\n${p.text}` }] }] } },
  view_bill_targets: { source, targets: [{ id, directives: [1] }] },
  get_legifrance_article: { date: p.date, texte: { nature: "CODE", titre: "Code civil" }, versions: [article] },
};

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
    ? { source: { ...source, versionId: "v2" }, targets: [{ id, directives: [1] }] } : replies[name]);
  assert.equal(entry.references[0].target, false);
});

test("ambiguous and expired versions are omitted", async () => {
  for (const versions of [[article, article], [{ ...article, date_fin: p.date }]]) {
    const entry = await resolveReferences(p, async name => name === "get_legifrance_article"
      ? { date: p.date, texte: { nature: "CODE", titre: "Code civil" }, versions } : replies[name]);
    assert.deepEqual(entry.references, []);
  }
});

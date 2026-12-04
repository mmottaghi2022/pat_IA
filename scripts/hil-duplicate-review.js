const D=require("/Users/mehdimottaghi/projects/pat_IA/node_modules/better-sqlite3");
const pat=new D("/Users/mehdimottaghi/projects/pat_IA/pat.db");
const diag=require("/Users/mehdimottaghi/projects/pat_IA/documents/diagnostics.js");
const row=pat.prepare("SELECT failure_id, notes FROM document_failures WHERE requirement_id = ? ORDER BY failure_id DESC LIMIT 1").get("workflow.duplicate_check");
if(!row){ console.log("NO HIL CASE FOUND"); process.exit(1); }
const notes=JSON.parse(row.notes);
const before=diag.view(pat,row.failure_id);
const canonical=notes.related[0];
diag.review(pat,{failure_id:row.failure_id,actor:"hil-reviewer (assistant, test bench)",action:"reclassify",
  classification:diag.CLASSES.AMBIGUITY,
  diagnosis:`DUPLICATE: proposed ${notes.proposedName} duplicates existing work. ${notes.related.length} workflow instance(s) already reference INV-1001 (${notes.related.join(", ")}), all active. Canonical: ${canonical}.`,
  correction:`Do not start ${notes.proposedName}. Keep ${canonical} canonical. The other instance (${notes.related.slice(1).join(", ") || "none"}) was created by the earlier missing-argument retry and should be closed by its workflow owner, not deleted here. No workflow state changed by HIL.`,
  note:"duplicate decision recorded; workflow state untouched"});
const after=diag.view(pat,row.failure_id);
console.log("HIL case #"+row.failure_id+" reviewed");
console.log("  original classification:",before.original.classification);
console.log("  effective classification:",after.effective_classification);
console.log("  history entries:",after.history.length);
console.log("  diagnosis:",String(after.diagnosis).slice(0,140));
console.log("  pending_review now:",diag.patterns(pat).pending_review);
pat.close();

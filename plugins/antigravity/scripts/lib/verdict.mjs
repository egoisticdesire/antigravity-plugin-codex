// Validate the CLI result locally as well, including line ranges and verdict consistency.
const severities = ["critical", "high", "medium", "low"];
const text = value => typeof value === "string" && value.trim().length > 0;

export const adversarialInstructions = [
  "Adversarial review. Challenge assumptions, rollback, retries, races and failure paths.",
  "Question the chosen design and trade-offs. Trace realistic inputs through partial completion, stale state, boundary conditions, data loss and recovery.",
  "Give particular weight to the supplied focus while covering other material risks in scope. Ground every claim in the provided evidence. Identify inferences, calibrate confidence and never invent paths or lines.",
  "Summarize whether to ship and why. Prefer one defensible issue to a list of weak possibilities. Check that every finding is actionable at its stated location.",
  "Report only material risks worth blocking on, with concrete evidence and a realistic failure path. Exclude style, trivial cleanup and speculation. Return only one JSON object, without fences or commentary.",
  "Use verdict (approve with no findings, needs-attention otherwise), summary (nonempty string), findings (array) and next_steps (array of nonempty strings).",
  "Each finding requires severity (" + severities.join(", ") + "), title, body with trigger and impact, file, line_start and line_end (positive integers in order), confidence (number from 0 to 1) and recommendation (string).",
  "Use nonempty strings for title, body and file. Do not add fields."
].join(" ");

function validFinding(item) {
  return item && Object.keys(item).length === 8 && severities.includes(item.severity) &&
    text(item.title) && text(item.body) && text(item.file) && typeof item.recommendation === "string" &&
    Number.isSafeInteger(item.line_start) && item.line_start > 0 &&
    Number.isSafeInteger(item.line_end) && item.line_end >= item.line_start &&
    typeof item.confidence === "number" && item.confidence >= 0 && item.confidence <= 1;
}

export function parseVerdict(response) {
  let review;
  try { review = JSON.parse(response); }
  catch { throw new Error("Invalid adversarial review JSON. Inspect the raw result."); }
  if (!review || Object.keys(review).length !== 4 || !text(review.summary) ||
      !Array.isArray(review.findings) || !review.findings.every(validFinding) ||
      !Array.isArray(review.next_steps) || !review.next_steps.every(text) ||
      review.verdict !== (review.findings.length ? "needs-attention" : "approve")) {
    throw new Error("Invalid adversarial review structure or verdict. Inspect the raw result.");
  }
  return review;
}

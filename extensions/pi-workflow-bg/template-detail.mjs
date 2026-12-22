// pi-workflow-bg template detail: FLOW extraction, the /wfbg-templates <name> detail
// report, and the unknown-name message.
//
// Pure logic shared by templates.ts (extractFlow feeds parseTemplate's flow field)
// and index.ts (the showTemplates handler renders the detail/unknown reports).
// Plain ESM for node 16 (no TS): imported by the .ts files and tested directly
// under node. It imports nothing
// from them, so there is no cycle.

// The FLOW block: a marked comment section in the template file (single source, engine-safe):
//   // FLOW-BEGIN
//   // <chart lines, each prefixed with "// ">
//   // FLOW-END
/** @param {string} script @returns {string | undefined} */
export function extractFlow(script) {
  const lines = script.split("\n");
  const begin = lines.findIndex((l) => l.trim() === "// FLOW-BEGIN");
  const end = lines.findIndex((l) => l.trim() === "// FLOW-END");
  if (begin < 0 || end < 0 || end <= begin) return undefined;
  const chart = lines.slice(begin + 1, end).map((l) => {
    if (l.startsWith("// ")) return l.slice(3);
    if (l.startsWith("//")) return l.slice(2);
    return l;
  });
  return chart.join("\n");
}

// The /wfbg-templates <name> detail report: name + one-line description, the args table
// (name, type, required, description), the template file path, and the flowchart in a
// fenced text block (monospace, unwrapped).
/** @param {{ name: string, description: string, args?: Record<string, { description: string, required?: boolean, type?: string }>, file: string, flow?: string }} template */
export function buildTemplateDetail(template) {
  const oneLine = (s) => String(s).replace(/\s+/g, " ").trim();
  const cell = (s) => oneLine(s).replace(/\|/g, "\\|");
  const lines = ["### Template: " + template.name, "", oneLine(template.description), ""];
  lines.push("| Arg | Type | Required | Description |", "|---|---|---|---|");
  const entries = template.args ? Object.entries(template.args) : [];
  if (entries.length === 0) {
    lines.push("| (none) |  |  |  |");
  } else {
    for (const [k, v] of entries) {
      lines.push("| " + cell(k) + " | " + cell(v.type || "") + " | " + (v.required ? "yes" : "no") + " | " + cell(v.description) + " |");
    }
  }
  lines.push("", "File: " + template.file, "", "#### Flowchart", "```text", template.flow || "(no flowchart in this template file)", "```");
  return lines.join("\n");
}

// Unknown-name message: names the miss and lists the installed templates (never a crash
// or a table dump).
/** @param {string} name @param {Map<string, unknown>} templates */
export function buildUnknownTemplate(name, templates) {
  const names = [...templates.keys()].sort().join(", ") || "(none)";
  return 'Unknown template "' + name + '". Available templates: ' + names + '.';
}

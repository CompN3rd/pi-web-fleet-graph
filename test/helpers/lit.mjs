import assert from "node:assert/strict";

export function templates(value) {
  if (Array.isArray(value)) return value.flatMap(templates);
  return value?.strings ? [value, ...value.values.flatMap(templates)] : [];
}

export function binding(template, name) {
  assert.ok(template?.strings, `Missing template for ${name}`);
  const index = template.strings.findIndex(part => part.split(/\s+/).at(-1) === name + "=");
  assert.notEqual(index, -1, `Missing binding ${name}`);
  return template.values[index];
}

export function text(value) {
  if (Array.isArray(value)) return value.map(text).join(" ");
  if (!value?.strings) return String(value ?? "");
  // Strip static markup before inserting text, including labels like "<1%".
  const markup = value.strings.map((s, i) => s + (i < value.values.length ? `\0${i}\0` : "")).join("");
  return markup.replace(/<[^>]+>/g, " ").replace(/\0(\d+)\0/g, (_, i) => text(value.values[i]))
    .replace(/\s+/g, " ").trim();
}

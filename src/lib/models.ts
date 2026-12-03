/** Split a `provider:model-id` string; null when it isn't that shape.
 * Commas are rejected: the platform's IXORA_MODELS uses them as separators. */
export function parseModelId(
  modelId: string,
): { provider: string; id: string } | null {
  if (modelId.includes(",")) return null;
  const idx = modelId.indexOf(":");
  if (idx <= 0 || idx === modelId.length - 1) return null;
  return { provider: modelId.slice(0, idx), id: modelId.slice(idx + 1) };
}

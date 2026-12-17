import { z } from "zod";

export function jsonSchemaOf(schema: z.ZodType): Record<string, unknown> {
  const { $schema: _ignored, ...json } = z.toJSONSchema(schema) as Record<string, unknown>;
  return json;
}

/** Parse a model's JSON reply; null when it isn't valid for the schema. Some models wrap JSON in a code fence. */
export function parseJsonReply<T>(text: string | null | undefined, schema: z.ZodType<T>): T | null {
  if (!text) return null;
  const unfenced = text.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  try {
    const parsed = schema.safeParse(JSON.parse(unfenced));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

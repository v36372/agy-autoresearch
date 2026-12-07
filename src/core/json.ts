export type JsonPrimitive = boolean | number | string | null;
export type JsonValue = Array<JsonValue> | JsonObject | JsonPrimitive;

export interface JsonObject {
  [key: string]: JsonValue | undefined;
}

export interface NumberMap {
  [key: string]: number | undefined;
}

export function isJsonValue(value: unknown): value is JsonValue {
  if (
    value === null ||
    typeof value === 'boolean' ||
    typeof value === 'number' ||
    typeof value === 'string'
  ) {
    return true;
  }
  if (Array.isArray(value)) {
    return value.every(isJsonValue);
  }
  if (typeof value === 'object') {
    for (const v of Object.values(value)) {
      if (v !== undefined && !isJsonValue(v)) {
        return false;
      }
    }
    return true;
  }
  return false;
}

export function isJsonObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value) && isJsonValue(value);
}

export function parseJsonValue(text: string): JsonValue | undefined {
  try {
    const parsed: unknown = JSON.parse(text);
    return isJsonValue(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

export function parseJsonObject(text: string): JsonObject | null {
  try {
    const parsed: unknown = JSON.parse(text);
    return isJsonObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

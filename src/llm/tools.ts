export type JsonSchema = Record<string, unknown>;

export interface ToolDefinition {
  name: string;
  description: string;
  parameters: JsonSchema;
}

export interface OpenAIToolSchema {
  type: 'function';
  function: ToolDefinition;
}

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => [key, stableValue(item)]));
  }
  return value;
}

export function toOpenAITool(definition: ToolDefinition): OpenAIToolSchema {
  return { type: 'function', function: { ...definition, parameters: stableValue(definition.parameters) as JsonSchema } };
}

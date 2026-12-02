/** Shared argument schemas and the tool definition builder. */
export interface IntegerArgument {
  type: 'integer';
  minimum: number;
  maximum: number;
  default?: number;
}
export interface StringArgument {
  type: 'string';
  minLength: number;
  maxLength: number;
  description: string;
}
export const zoneId = {
  type: 'integer',
  minimum: 0,
  maximum: Number.MAX_SAFE_INTEGER,
} as const;
export const orderId = {...zoneId, minimum: 1};
export const minutes = {...zoneId, maximum: 1440};
export const timeZone = {
  type: 'string',
  minLength: 1,
  maxLength: 64,
  description: 'Часовой пояс IANA, например Europe/Moscow.',
} as const;

export function tool(
  description: string,
  properties: Record<string, IntegerArgument | StringArgument> = {},
  required: string[] = [],
) {
  return {
    description,
    parameters: {
      type: 'object',
      properties,
      required,
      additionalProperties: false,
    },
  };
}

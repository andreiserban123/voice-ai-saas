import { z } from "zod";

export const elevenModelIdSchema = z.string().trim().min(1).max(200);

// Accept new provider IDs without depending on the SDK's bundled model enum.
export const elevenModelCatalogSchema = z.object({
  llms: z.array(z.object({
    llm: elevenModelIdSchema,
    deprecation_info: z.object({
      is_deprecated: z.boolean(),
      replacement_model: z.string().nullish(),
    }).nullish(),
  })),
});

export type ElevenModel = { id: string; deprecated: boolean; replacementModel: string | null };

export function parseElevenModels(data: unknown): ElevenModel[] {
  const catalog = elevenModelCatalogSchema.parse(data);
  return [...new Map(catalog.llms.map((model) => [model.llm, {
    id: model.llm, deprecated: model.deprecation_info?.is_deprecated ?? false,
    replacementModel: model.deprecation_info?.replacement_model ?? null,
  }])).values()];
}

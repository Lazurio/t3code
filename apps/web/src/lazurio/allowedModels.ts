import { isModelAllowed, type ProviderInstanceId, type ServerSettings } from "@t3tools/contracts";

/**
 * Lazurio overlay: the model options an instance offers, without those the setting `allowedModels`
 * leaves out. The server refuses them anyway; this keeps them out of every picker.
 */
export const keepAllowedModelOptions = <T extends { readonly slug: string }>(
  settings: Pick<ServerSettings, "allowedModels">,
  instanceId: ProviderInstanceId,
  options: T[],
): T[] =>
  settings.allowedModels?.[instanceId] === undefined
    ? options
    : options.filter((option) =>
        isModelAllowed(settings.allowedModels, { instanceId, model: option.slug }),
      );

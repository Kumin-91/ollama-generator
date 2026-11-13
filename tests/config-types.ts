import { type InferParsedConfig } from "@lmstudio/sdk";
import { configSchematics, globalConfigSchematics } from "../src/config";

declare const globalConfig: InferParsedConfig<typeof globalConfigSchematics>;
declare const chatConfig: InferParsedConfig<typeof configSchematics>;
const temperature = globalConfig.get("temperatureOption");
const value: number = temperature.value;
const checked: boolean = temperature.checked;
const model: string = chatConfig.get("model");
const contextLength: number = globalConfig.get("contextLengthOption").value;
const stopStrings: string | string[] = globalConfig.get("stopStrings");
const keepAlive: number = globalConfig.get("keepAliveOption").value;
// @ts-expect-error Unknown keys must remain invalid after extending the SDK builder.
globalConfig.get("missingSetting");
// @ts-expect-error Checkbox state must retain the SDK boolean type.
const invalidChecked: string = temperature.checked;
// @ts-expect-error Numeric values must retain the SDK number type.
const invalidValue: string = temperature.value;

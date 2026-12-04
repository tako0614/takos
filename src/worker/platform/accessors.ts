import type {
  ControlPlatform,
  PlatformConfig,
  PlatformServices,
} from "./platform-config.ts";
import type { Context } from "hono";
import { getPlatformContext } from "./context.ts";

export function getPlatform<
  TBindings extends object,
  TVariables extends object,
>(
  c: Context<
    { Bindings: TBindings; Variables: TVariables }
  >,
): ControlPlatform<TBindings> {
  const platform = getPlatformContext(c);
  if (platform) return platform;
  throw new Error(
    "Platform context missing. Entry points must inject PLATFORM explicitly.",
  );
}

export function getPlatformConfig<
  TBindings extends object,
  TVariables extends object,
>(
  c: Context<
    { Bindings: TBindings; Variables: TVariables }
  >,
): PlatformConfig {
  return getPlatform(c).config;
}

export function getPlatformServices<
  TBindings extends object,
  TVariables extends object,
>(
  c: Context<
    { Bindings: TBindings; Variables: TVariables }
  >,
): PlatformServices {
  return getPlatform(c).services;
}

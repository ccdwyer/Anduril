import { APP_DISPLAY_NAME } from "@t3tools/contracts/appIdentity";
import { IOSConfig } from "expo/config-plugins";

export const iosProject = IOSConfig.XcodeUtils.sanitizedName(APP_DISPLAY_NAME);
export const iosDevProject = IOSConfig.XcodeUtils.sanitizedName(`${APP_DISPLAY_NAME} Dev`);

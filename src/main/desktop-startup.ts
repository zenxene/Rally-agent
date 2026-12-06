import { app } from "electron";
import type { DesktopSettings } from "../shared/desktop.ts";
import { APP_ID } from "./branding.ts";

/** The OS owns this setting, including changes made in system settings. */
export function loginItemState(): Pick<DesktopSettings, "openAtLogin" | "loginItemAvailable"> {
  if (!app.isPackaged) return { openAtLogin: false, loginItemAvailable: false };
  if (process.platform === "darwin") {
    return { openAtLogin: app.getLoginItemSettings().openAtLogin, loginItemAvailable: true };
  }
  if (process.platform !== "win32") return { openAtLogin: false, loginItemAvailable: false };
  const settings = app.getLoginItemSettings({ path: process.execPath, args: [] });
  return {
    openAtLogin: settings.openAtLogin && settings.launchItems.some(item => item.name === APP_ID && item.scope === "user" && item.enabled),
    loginItemAvailable: true,
  };
}

export function setOpenAtLogin(value: unknown): void {
  if (typeof value !== "boolean") throw Error("无效的开机自启设置");
  if (!app.isPackaged || (process.platform !== "win32" && process.platform !== "darwin")) throw Error("开机自启仅适用于安装版");
  if (process.platform === "darwin") {
    app.setLoginItemSettings({ openAtLogin: value });
  } else {
    // NSIS keeps Rally.exe at a stable path; never register the development Electron executable.
    app.setLoginItemSettings({ name: APP_ID, path: process.execPath, args: [], openAtLogin: value, enabled: value });
  }
  if (loginItemState().openAtLogin !== value) throw Error("系统未应用开机自启设置，请检查系统的启动应用权限");
}

// Where the firmware manifest and its flash parts live. By default they come from the
// same origin as the app (the Pages deploy mirrors the latest firmware-v* release into
// firmware/latest/), because GitHub's release asset host sends no CORS headers.
// VITE_FIRMWARE_BASE_URL overrides it for local tests. No URL is hardcoded here.

interface FirmwareEnv {
  readonly BASE_URL?: string;
  readonly VITE_FIRMWARE_BASE_URL?: string;
}

/** Base URL of the firmware files, always ending with '/'. */
export function firmwareBaseUrl(env: FirmwareEnv = import.meta.env): string {
  const override = env.VITE_FIRMWARE_BASE_URL?.trim();
  const url = override ? override : `${env.BASE_URL ?? '/'}firmware/latest/`;
  return url.endsWith('/') ? url : `${url}/`;
}

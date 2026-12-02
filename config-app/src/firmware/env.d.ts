// Build-time settings for the firmware update module (Vite exposes VITE_* vars).
interface ImportMetaEnv {
  /** Overrides where the firmware manifest and parts are fetched from (local tests). */
  readonly VITE_FIRMWARE_BASE_URL?: string;
}

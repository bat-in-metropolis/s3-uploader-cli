import js from "@eslint/js";
import tseslint from "typescript-eslint";

export default [
  { ignores: ["dist/**", "coverage/**", ".local/**", ".pnpm-store/**"] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
];

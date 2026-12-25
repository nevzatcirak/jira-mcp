import tseslint from "typescript-eslint";

export default tseslint.config(
  { ignores: ["dist/", "dist-benchmark/", "node_modules/"] },
  ...tseslint.configs.recommended,
  {
    rules: {
      "@typescript-eslint/no-explicit-any": "off",
    },
  },
  {
    // Pre-existing minified guard script; unused bindings are generated.
    files: ["scripts/check-org.mjs"],
    rules: {
      "@typescript-eslint/no-unused-vars": "off",
    },
  },
);

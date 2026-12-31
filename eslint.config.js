// ESLint flat config for t-pull.
//
// Scope:
//   - src/**: typescript-eslint recommended + the type-checked subset
//     (project-scoped to tsconfig.json, which only includes src/**).
//   - test/**, examples/**, this file: plain JS with @eslint/js recommended
//     and Node globals.
//
// Prettier is intentionally NOT part of this setup: the project does not
// reformat whole files, and introducing a formatter would rewrite the entire
// codebase. See docs/development.md ("Tests and CI").
import js from "@eslint/js";
import globals from "globals";
import tseslint from "typescript-eslint";

export default tseslint.config(
  {
    // Never lint build output, coverage reports or golden fixtures.
    ignores: ["dist/**", "coverage/**", "node_modules/**", "test/golden/**"],
  },
  {
    // Plain JavaScript: tests, examples and this config file.
    files: ["**/*.{js,mjs,cjs}"],
    extends: [js.configs.recommended],
    languageOptions: {
      ecmaVersion: 2023,
      sourceType: "module",
      globals: { ...globals.node },
    },
  },
  {
    // TypeScript everywhere: recommended (non-type-aware) rules.
    files: ["**/*.{ts,tsx}"],
    extends: [tseslint.configs.recommended],
  },
  {
    // Type-aware rules for application source only, so tests stay cheap.
    // tsconfig.json only includes src/**, which keeps the project scope small.
    files: ["src/**/*.{ts,tsx}"],
    extends: [tseslint.configs.recommendedTypeChecked],
    languageOptions: {
      parserOptions: {
        project: "./tsconfig.json",
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      // The pack forbids `any` and `@ts-ignore` in src/; the code is already
      // clean, these keep it that way.
      "@typescript-eslint/no-explicit-any": "error",
      "@typescript-eslint/ban-ts-comment": [
        "error",
        {
          // `@ts-expect-error` needs a justification; everything else is
          // outright banned (true = the directive is disallowed).
          "ts-expect-error": "allow-with-description",
          "ts-ignore": true,
          "ts-nocheck": true,
          "ts-check": true,
        },
      ],
      // Fire-and-forget promises hide failures; await them or handle them.
      "@typescript-eslint/no-floating-promises": "error",
      // Interface implementations name unused parameters with a leading
      // underscore (e.g. `_thread`); allow that convention for parameters.
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_" }],
    },
  },
  {
    // Test files may import helpers for their side effects and keep
    // intentionally unused bindings while iterating on fixtures.
    files: ["test/**/*.{js,mjs,cjs}"],
    rules: {
      "no-unused-vars": "off",
    },
  },
);

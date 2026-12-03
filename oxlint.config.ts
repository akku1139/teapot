import { defineConfig } from "oxlint";

export default defineConfig({
  rules: {
    "typescript/no-meaningless-void-operator": "error",
    "typescript/no-duplicate-type-constituents": "error",
    "typescript/unbound-method": "error",
    "typescript/await-thenable": "error",
    "typescript/no-unsafe-type-assertion": "off",
    "typescript/no-explicit-any": "off",
    "typescript/no-base-to-string": "off",
    "typescript/restrict-template-expressions": "off",
    "typescript/no-floating-promises": "off",
    "eslint/no-control-regex": "off",
    "unicorn/no-useless-spread": "off",
    "eslint/no-unassigned-vars": "off"
  },
  overrides: [
    {
      files: [
        "**/*.test.ts",
        "**/test/**/*.ts",
        "**/scripts/**/*.ts",
        "**/scripts/**/*.mjs"
      ],
      rules: {
        "typescript/await-thenable": "off",
        "typescript/unbound-method": "off",
        "typescript/no-meaningless-void-operator": "off",
        "eslint/no-unused-vars": "off",
        "eslint/no-misleading-character-class": "off",
        "typescript/no-misused-spread": "off",
        "typescript/no-redundant-type-constituents": "off",
        "unicorn/no-empty-file": "off",
        "oxc/const-comparisons": "off",
        "eslint/no-unused-expressions": "off"
      }
    }
  ]
});

# Vxture AI Coding Rules

**Version**: 1.2.0
**Last Updated**: 2026-12-29

This document defines the **AI coding rules** for all tasks in the Vxture Monorepo.
It ensures consistent, high-quality, and maintainable code generation.

---

## 1. Scope

- AI should only modify **explicitly targeted packages or files**.
- Do **not** touch other packages, directories, or docs unless explicitly requested.
- Phase-specific tasks must only operate on the current package (e.g., `@vxture/shared` in Phase 2).
- Do **not delete or move prompt files** or existing documentation.

---

## 2. Package Boundaries

- Follow the [package boundary rules](../../30-design/architecture/02-package-boundaries.md) for layer duties and allowed dependencies.
- Keep types, constants, and utilities within the responsibilities of the current package.

---

## 3. Allowed Code Types

- **Shared layer (`@vxture/shared`)**: utilities, constants, TypeScript types only.
- **Core layer (`@vxture/core-*`)**: platform infrastructure, API clients, base types.
- **Service layer (`@vxture/service-*`)**: business logic services.
- **UI/Portal layers**: components, pages, hooks, layouts.

> AI must not mix layer responsibilities.

---

## 4. Dependencies

- Portal calls to server capabilities go through BFF HTTP. Portal imports of Core packages use the exact [public entrypoints listed in §1.1](../../30-design/architecture/02-package-boundaries.md#11-portal-public-core-entrypoints).
- Use the dependency rules linked above when adding an internal import, and avoid circular dependencies.

---

## 5. TypeScript Practices

- Use **composite tsconfig** where applicable.
- Use path aliases (e.g., `@vxture/shared`, `@vxture/service-billing`) for all cross-package imports.
- Modular and clean code; keep each file focused on one responsibility.
- Export public symbols via `src/index.ts`. Use the owning package’s `exports` for the public entrypoints listed in §1.1.
- **Type Imports/Exports**:
  - Always use `import type` for importing types-only: `import type { UserInfo } from '@vxture/shared';`
  - Always use `export type` for exporting types-only in index files: `export type { UserInfo } from './types';`
  - Never use `export *` for type-only files; explicitly list exports with `export type`
  - Value exports (functions, constants, classes) use regular `export`

---

## 6. Comment and Documentation Standards

- Follow the [comment guidelines](./03-coding-comments.md).
- All files must include:
  - `@package` – package name
  - `@layer` – layer (Presentation, Application, Domain, Infrastructure, Shared)
  - `@category` – submodule or feature category
  - `@author` and `@date` for new files. Use `AI-Generated` as the author for AI-generated files.
- Use **section comments** to organize types, constants, and utils.
- Prefer **"why" explanations**, not "what" explanations.
- Keep comments up-to-date whenever code changes.
- Write code comments and identifiers in **English**. Localize user-facing copy as required.

---

## 7. AI Behavior Rules

1. **Copy-Paste Ready** — All generated code must be immediately usable.
2. **Do not generate unrelated packages or features.**
3. **Respect file and folder structure** as outlined in architecture docs.
4. **Preserve all existing documentation and prompt files**.
5. **Provide example import statements** for other layers if relevant.
6. Follow the [code style](./02-coding-style.md) and TypeScript best practices.

---

## 8. User Confirmation Gates

AI tools must treat user confirmation as a mandatory gate before changing repository state or deployment state.

### 8.1 Allowed Without Confirmation

- Read files, inspect git status, inspect logs, and run local non-destructive diagnostics.
- Run local validation commands that do not write persistent artifacts or change remote state.
- Explain findings, risks, and proposed changes.

### 8.2 Requires Confirmation Before File Edits

Before editing any file, AI must state:

- target files
- intended changes
- expected impact

File edits may start only after the user explicitly confirms the proposed edit scope.

### 8.3 Requires Confirmation Before Git or CI/CD Actions

The following actions require a separate explicit confirmation for the current task:

- `git commit`
- `git push`
- creating or updating pull requests
- merging pull requests
- triggering CI/CD workflows manually
- promoting `develop` to `beta`, or `beta` to `main`
- deploying to beta or production

Before these actions, AI must provide:

- change summary
- verification already completed
- target branch, pull request, workflow, or environment
- expected side effects

Historical confirmation from another task or previous step must not be reused.

### 8.4 Requires Separate Confirmation For Destructive Operations

Destructive operations must never be bundled with code confirmation. They require a standalone confirmation that names the destructive scope.

Examples:

- deleting files or directories
- deleting Docker containers, volumes, networks, or images
- clearing database data
- overwriting environment files or secrets
- resetting servers
- changing certificates, DNS, or production runtime configuration

---

## 9. Service Layer Rules

- New services always go in `services/{domain}/{name}/` — identify the domain first.
- Package name is always `@vxture/service-{name}` — domain prefix never appears in package name.
- Import services using `@vxture/service-{name}` — never reference domain path in imports.
- Existing service package names (`@vxture/service-billing`, etc.) must not be changed.
- Current domains: `commerce` (billing, subscription), `support` (ticket).
- When adding a new domain, create the domain directory — no workspace config changes needed.

---

## 10. Output Guidelines

- Output full directory structure with files.
- Provide TypeScript content for each file.
- Include example usage import statements.
- Ensure AI output is **modular, maintainable, and aligned with package boundaries**.

---

## 11. Notes

- Treat each task as **layer-specific and scoped**.
- Do not introduce feature-specific logic into shared/core packages.
- Merge previous code if present; do not overwrite blindly.
- This document is **permanent** and should not be deleted automatically by AI.

---

End of document.

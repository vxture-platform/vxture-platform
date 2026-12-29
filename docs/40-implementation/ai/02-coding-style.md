# Vxture AI Coding Style

**Version**: 1.2.0
**Last Updated**: 2026-12-29

This document defines how AI should generate code for the Vxture project.

---

# General Rules

1. Always use **TypeScript**.
2. Avoid `any` type unless absolutely necessary.
3. Prefer small modular files.
4. Each file should have a single responsibility.

---

# File Structure

Each module should follow this pattern:

```
module/
 ├ index.ts
 ├ types.ts
 ├ constants.ts
 ├ utils.ts
```

---

# Naming Conventions

| Item       | Style      |
| ---------- | ---------- |
| variables  | camelCase  |
| functions  | camelCase  |
| types      | PascalCase |
| interfaces | PascalCase |
| constants  | UPPER_CASE |

Example:

```
getUserProfile()
UserProfile
API_TIMEOUT
```

---

# Export Style

Prefer **named exports**.

Correct:

```ts
export function createUser() {}
```

Avoid:

```ts
export default function createUser() {}
```

---

# TypeScript Rules

Always enable strict typing.

Example:

```ts
type User = {
  id: string;
  name: string;
};
```

Avoid implicit any.

---

# Function Design

Functions should:

- be pure when possible
- avoid side effects
- be small and composable

Example:

```ts
function formatDate(date: Date): string;
```

---

# Comments

Write code comments and identifiers in **English**. Use the [comment guidelines](./03-coding-comments.md) for file headers, section comments, and JSDoc.

---

# Dependency Rules

Follow the [package boundary rules](../../30-design/architecture/02-package-boundaries.md). Portals call server capabilities through BFF HTTP and use the exact Core import paths listed under [Portal public Core entrypoints](../../30-design/architecture/02-package-boundaries.md#11-portal-public-core-entrypoints).

Import domain services using `@vxture/service-{name}`.

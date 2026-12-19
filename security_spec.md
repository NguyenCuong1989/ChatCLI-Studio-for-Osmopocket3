# Security Specification — ChatCLI-Studio Firestore Rules

## 1. Data Invariants
1. **Default Deny**: Every unmatched path is denied read and write (`match /{document=**}`).
2. **Owner Isolation & PII**: `/users/{userId}` stores `email` (PII) and is strictly readable/writable only when `request.auth.uid == userId` and `resource.data.ownerId == request.auth.uid`. Blanket `isSignedIn()` reads are forbidden.
3. **Subcollection Master Gate**: Every document under `/users/{userId}/snapshots/{snapshotId}` and `/users/{userId}/workspaceItems/{itemId}` belongs strictly to the parent `userId` (`ownerId == userId == request.auth.uid`). Parent `/users/{userId}` must exist when creating child documents.
4. **Verified Writes Only**: All write operations require `request.auth.token.email_verified == true`.
5. **Immutable Ownership & Timestamps**: `ownerId` and `createdAt` cannot change after creation; `createdAt` and `updatedAt` must equal `request.time`.
6. **Terminal State Lock**: Once a `StudioSnapshot` reaches `status == 'archived'`, no further updates are permitted (only delete by owner).
7. **Strict Keys & Size Bounds**: Every document enforces `hasAll` + `hasOnly` on create, `affectedKeys().hasOnly(...)` on update, and explicit `.size()` limits on every string field matching `firebase-blueprint.json`.
8. **Zero Secret Persistence**: No API keys, OAuth access tokens, or secret vault entries are permitted in any Firestore schema.

## 2. "Dirty Dozen" Attack Payloads (Expected: `PERMISSION_DENIED`)
1. Unauthenticated read on `/users/uidA`
2. Cross-user read on `/users/uidB` while signed in as `uidA`
3. Unverified email (`email_verified: false`) attempting `create` on `/users/uidA`
4. Shadow field injection (`isAdmin: true`) on `/users/uidA` create
5. Identity spoofing (`ownerId: "uidB"`) on `/users/uidA/snapshots/s1` create
6. Orphaned snapshot create when `/users/uidA` does not exist
7. Poisoned document ID (`"a".repeat(200)` or `"bad/id$1"`) on `/users/uidA/snapshots/{id}`
8. Oversized string (`note` > 500 chars or `title` > 120 chars) on `StudioSnapshot`
9. Client-spoofed `createdAt` timestamp != `request.time`
10. Updating immutable `ownerId` or `createdAt` on `StudioSnapshot`
11. Updating a `StudioSnapshot` whose existing `status` is `'archived'`
12. Unscoped `list` query on `/users/uidB/snapshots` as `uidA`

## 3. Verification Strategy
- Rules are drafted in `DRAFT_firestore.rules`, linted with ESLint + `@firebase/eslint-plugin-security-rules` until zero errors/vulnerabilities remain, audited against every Dirty Dozen case, finalized in `firestore.rules`, and deployed via `fax.DeployRules`.

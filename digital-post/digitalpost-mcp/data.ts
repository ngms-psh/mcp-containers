// From digitalpost-mcp 49b05ae (packages/digitalpost/src: redact.ts, schema.ts and eboks-api.ts), see
// ../LICENSE.digitalpost-mcp. What the services answer, in the shape we give on. Only the fields named here
// come through, so the identity numbers that are also in the answers never do.
//
// Ours differs in this: a folder in e-Boks has the same fields as one in Digital Post.
import { z } from "zod";

export interface Mailbox {
  id: string;
  ownerType: string | null;
  ownerName: string | null;
}
export interface Folder {
  id: string;
  name: string | null;
  folderType: string | null;
  parentFolderId: string | null;
}

const text = z.string().nullish();
const id = z.union([z.string().min(1), z.number()]).transform(String); // e-Boks has both

const mailboxes = z.object({ mailboxes: z.array(z.object({ id: z.string().min(1), ownerType: text, ownerName: text })) });
export const toMailboxes = (json: unknown): Mailbox[] =>
  mailboxes.parse(json).mailboxes.map((one) => ({ id: one.id, ownerType: one.ownerType ?? null, ownerName: one.ownerName ?? null }));

const folder = z.object({ id: z.string().min(1), name: text, folderType: text, parentFolderId: text });
const folders = z.union([z.array(folder), z.object({ folders: z.array(folder) }).transform((found) => found.folders)]);
export const toFolders = (json: unknown): Folder[] =>
  folders.parse(json).map((one) => ({
    id: one.id,
    name: one.name ?? null,
    folderType: one.folderType ?? null,
    parentFolderId: one.parentFolderId ?? null,
  }));

const eBoksFolder = z.object({
  id,
  name: text,
  type: text,
  parent: z.object({ id: id.nullish() }).nullish(),
  get folders() {
    return z.array(eBoksFolder).nullish();
  },
});
const eBoksFolders = z.union([
  z.array(eBoksFolder),
  z.object({ folders: z.array(eBoksFolder) }).transform((found) => found.folders),
]);
/** e-Boks has folders inside folders. Here they are in one list. */
export function toEBoksFolders(json: unknown): Folder[] {
  const flat = (all: z.infer<typeof eBoksFolder>[], parentId: string | null): Folder[] =>
    all.flatMap((one) => [
      { id: one.id, name: one.name ?? null, folderType: one.type ?? null, parentFolderId: one.parent?.id ?? parentId },
      ...flat(one.folders ?? [], one.id),
    ]);
  return flat(eBoksFolders.parse(json), null);
}

export const toName = (json: unknown): string | null => z.object({ name: text }).parse(json).name ?? null;

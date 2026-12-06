import { applyMemoEdits, replaceTodoStatus, type Memo, type MemoEdit } from "../memo"

export type HousekeepingMemoEdit =
    | { kind: "edit-memo"; edits: readonly MemoEdit[] }
    | { kind: "replace-memo"; memo: Memo | null }
    | { kind: "replace-todo-status"; todos: unknown[] }

export async function readWorkingMemo(
    readEntryMemo: () => Promise<Memo | null>,
    edits: readonly HousekeepingMemoEdit[],
): Promise<Memo | null> {
    let memo = structuredClone(await readEntryMemo())
    for (const edit of edits) {
        switch (edit.kind) {
            case "edit-memo":
                memo = applyMemoEdits(memo ?? [], edit.edits).memo
                break
            case "replace-memo":
                memo = structuredClone(edit.memo)
                break
            case "replace-todo-status":
                memo = replaceTodoStatus(memo, edit.todos)
                break
        }
    }
    return memo
}

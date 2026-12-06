import { useEffect, useRef, useState } from "react";
import { Effect, Fiber } from "effect";

import { Layout } from "@earendil-works/elanor-react";
import type { AuthenticationStatus, DocumentResponse } from "@earendil-works/inkling-protocol";

import type { ApiClientService, ApiError } from "./api.ts";
import { useAppContext } from "./app-context.tsx";
import { CollaborationClientError } from "./collaboration.ts";
import type { ConnectionState } from "./collaboration.ts";
import { ConfirmationDialog } from "./components/confirmation-dialog.tsx";
import { metadataWithFrontmatter } from "./components/document-metadata.ts";
import { EditorComments } from "./components/editor-comments.tsx";
import type { EditorCommentsHandle } from "./components/editor-comments.tsx";
import { EditorToolbar } from "./components/editor-toolbar.tsx";
import { connectionLabel, EditorWorkbench } from "./components/editor-workbench.tsx";
import type { HistoryPreview } from "./components/history-control.tsx";
import { GuestIdentityDialog } from "./components/guest-identity-dialog.tsx";
import { useEffectAction } from "./effect-hooks.ts";
import { browserRuntime } from "./effect-runtime.ts";
import { useDocumentMarkdown } from "./markdown.tsx";
import type { ReferenceResolutionRecord } from "./markdown.tsx";
import { documentHref, storedGuestName, storeGuestName } from "./ui.ts";
import { accountPerson, collectFrontmatterVocabulary } from "./frontmatter-completion.ts";
import type { FrontmatterVocabulary } from "./frontmatter-completion.ts";
import { useEditorSession } from "./use-editor-session.ts";
import styles from "./components/editor.module.css";

export interface EditorScreenProps {
  readonly account?: NonNullable<AuthenticationStatus["principal"]> | undefined;
  readonly api: ApiClientService;
  readonly capabilityToken: string | undefined;
  readonly document: DocumentResponse;
  readonly frontmatterVocabulary: FrontmatterVocabulary;
  readonly references?: ReferenceResolutionRecord | undefined;
  readonly shared: boolean;
}

export function EditorScreen({
  account,
  api,
  capabilityToken,
  document: initial,
  frontmatterVocabulary: initialVocabulary,
  references,
  shared,
}: EditorScreenProps): React.JSX.Element {
  const { navigate, setHeaderDocument, setParticipants, setStatus, showToast } = useAppContext();
  const previewRef = useRef<HTMLElement>(null);
  const commentsButtonRef = useRef<HTMLButtonElement>(null);
  const editorCommentsRef = useRef<EditorCommentsHandle>(null);
  const [metadata, setMetadata] = useState(initial.metadata);
  const [comments, setComments] = useState(initial.comments);
  const [historyPreview, setHistoryPreview] = useState<HistoryPreview>();
  const [displayName, setDisplayName] = useState<string | undefined>(
    () =>
      // Signed-in people who open a share link edit as themselves, not as guests.
      account?.displayName ?? (shared ? storedGuestName() : "Workspace member"),
  );
  const [permissions, setPermissions] = useState<readonly string[]>();
  const [previewRevision, setPreviewRevision] = useState(0);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [connectionState, setConnectionState] = useState<ConnectionState>("connecting");
  const deleteDocument = useEffectAction<
    { readonly documentId: string; readonly expectedRevision: number },
    void,
    ApiError
  >(({ documentId, expectedRevision }) => api.deleteDocument(documentId, expectedRevision));
  const frontmatterVocabulary = useCatalogVocabulary(
    api,
    initial,
    initialVocabulary,
    account,
    shared,
  );
  const initiallyEditable = !shared || initial.metadata.sharing.access === "edit";
  const { body, editorHostRef, sessionRef, sessionRevision, yRevision } = useEditorSession({
    capabilityToken,
    displayName,
    documentId: initial.metadata.id,
    frontmatterVocabulary,
    initialBody: initial.body,
    initiallyEditable,
    identityId: account?.id,
    rfcNumber: metadata.rfcNumber,
    onComments: setComments,
    onError: (message) => showToast(message, "error"),
    onMetadata: setMetadata,
    onParticipants: setParticipants,
    onPermissions: (actions) => {
      setPermissions(actions);
      if (!actions.includes("edit-body")) setPreviewOpen(false);
    },
    onRevision: (revision) =>
      setMetadata((current) =>
        revision > current.headRevision ? { ...current, headRevision: revision } : current,
      ),
    onState: (state) => {
      setConnectionState(state);
      setStatus({ label: connectionLabel(state), state });
    },
    shared,
  });
  useEffect(() => {
    setStatus({ label: connectionLabel("connecting"), state: "connecting" });
    return () => setStatus(undefined);
  }, [setStatus]);

  const canEdit = permissions?.includes("edit-body") ?? initiallyEditable;
  const canComment = permissions?.includes("comment") ?? false;
  const canDelete = permissions?.includes("delete") ?? false;
  const canEditMetadata = permissions?.includes("edit-metadata") ?? !shared;
  const canMoveToWorkspace = permissions?.includes("move-to-workspace") ?? false;
  const canManageSharing = permissions?.includes("manage-sharing") ?? false;
  const canMakePersonal = permissions?.includes("make-personal") ?? false;
  const rendered = useDocumentMarkdown(api, body, metadata, references);
  const historyRendered = useDocumentMarkdown(
    api,
    historyPreview?.document.body ?? "",
    historyPreview?.document.metadata ?? metadata,
    references,
  );
  const publishBlockedLabel =
    connectionState === "connecting"
      ? "Connecting…"
      : connectionState === "disconnected"
        ? "Offline"
        : rendered.loading
          ? "Checking…"
          : rendered.error === undefined
            ? undefined
            : "Fix frontmatter";
  const saveChanges = (): Effect.Effect<void, CollaborationClientError> =>
    sessionRef.current?.client?.flush ??
    Effect.fail(
      new CollaborationClientError({
        message: "Inkling cannot save until the editor is connected.",
      }),
    );
  // Edits save continuously; ⌘S / Ctrl+S confirms that everything typed so far is durable
  // instead of opening the browser's save dialog.
  const flushRef = useRef(saveChanges);
  flushRef.current = saveChanges;
  useEffect(() => {
    let saving: Fiber.RuntimeFiber<void> | undefined;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key.toLowerCase() !== "s" || !(event.metaKey || event.ctrlKey) || event.altKey) {
        return;
      }
      event.preventDefault();
      if (saving !== undefined) return;
      saving = browserRuntime.runFork(
        flushRef.current().pipe(
          Effect.match({
            onFailure: (error) => showToast(error.message, "error"),
            onSuccess: () => showToast("All changes saved.", "success"),
          }),
          Effect.ensuring(Effect.sync(() => (saving = undefined))),
        ),
      );
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      if (saving !== undefined) browserRuntime.runFork(Fiber.interrupt(saving));
    };
  }, [showToast]);
  const previewMetadata = metadataWithFrontmatter(
    metadata,
    rendered.frontmatter,
    rendered.title,
    frontmatterVocabulary.people,
  );
  const displayedPreview = historyPreview === undefined ? rendered : historyRendered;
  const displayedPreviewMetadata =
    historyPreview === undefined
      ? previewMetadata
      : metadataWithFrontmatter(
          historyPreview.document.metadata,
          historyRendered.frontmatter,
          historyRendered.title,
          frontmatterVocabulary.people,
        );

  // A stable key, so the header only updates when the labels change.
  const headerLabels = previewMetadata.labels.join("\n");
  useEffect(() => {
    document.title = previewMetadata.title;
    setHeaderDocument({
      id: previewMetadata.id,
      labels: headerLabels.split("\n").filter((label) => label !== ""),
      rfcNumber: previewMetadata.rfcNumber,
      title: previewMetadata.title,
    });
  }, [
    headerLabels,
    previewMetadata.id,
    previewMetadata.rfcNumber,
    previewMetadata.title,
    setHeaderDocument,
  ]);
  useEffect(() => () => setHeaderDocument(undefined), [setHeaderDocument]);

  const openCount = comments.threads.filter((thread) => !thread.resolved).length;
  const layoutClass = [
    styles["layout"],
    canEdit ? undefined : styles["readerMode"],
    previewOpen ? styles["previewOpen"] : undefined,
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <Layout.Main
      className={layoutClass}
      data-preview-open={previewOpen ? "" : undefined}
      id="app"
      onClick={(event) => editorCommentsRef.current?.handleWorkbenchClick(event.target)}
      tabIndex={-1}
    >
      <EditorToolbar
        api={api}
        canDelete={canDelete}
        canEdit={canEdit}
        canEditMetadata={canEditMetadata}
        canMakePersonal={canMakePersonal}
        canManageSharing={canManageSharing}
        canMoveToWorkspace={canMoveToWorkspace}
        commentsButtonRef={commentsButtonRef}
        metadata={metadata}
        onAttachment={(attachment) => {
          const session = sessionRef.current;
          if (session === undefined) return;
          const selection = session.editor.state.selection.main;
          const label = attachment.filename.replaceAll("[", "").replaceAll("]", "");
          const insertedMarkdown = attachment.mediaType.startsWith("image/")
            ? `![${label}](${attachment.url})`
            : `[${label}](${attachment.url})`;
          session.editor.dispatch({
            changes: { from: selection.from, insert: insertedMarkdown, to: selection.to },
            selection: { anchor: selection.from + insertedMarkdown.length },
          });
        }}
        onDelete={() => setDeleteOpen(true)}
        onHistoryPreview={(preview) => {
          setHistoryPreview(preview);
          if (preview !== undefined) setPreviewOpen(true);
        }}
        onHistoryRestored={(document) => {
          setHistoryPreview(undefined);
          setMetadata(document.metadata);
          setComments(document.comments);
        }}
        onMetadataChanged={setMetadata}
        onOpenComments={() => editorCommentsRef.current?.openControls()}
        onSharingChanged={(response) =>
          setMetadata((current) => ({
            ...current,
            headRevision: response.revision,
            sharing: response.policy,
          }))
        }
        onTogglePreview={() => setPreviewOpen((open) => !open)}
        openCommentCount={openCount}
        previewOpen={previewOpen}
        publishBlockedLabel={publishBlockedLabel}
        publicationMetadata={previewMetadata}
        saveChanges={saveChanges}
        shared={shared}
      />
      <EditorWorkbench
        connectionState={connectionState}
        editor={sessionRef.current?.editor}
        editorHostRef={editorHostRef}
        onClosePreview={() => setPreviewOpen(false)}
        onPreviewRendered={() => {
          if (historyPreview === undefined) setPreviewRevision((revision) => revision + 1);
        }}
        onPreviewSelection={(range) => {
          if (historyPreview === undefined) editorCommentsRef.current?.setPreviewSelection(range);
        }}
        historyBody={historyPreview?.document.body}
        historyChanges={historyPreview?.changes}
        previewHeadings={displayedPreview.headings}
        previewHtml={displayedPreview.html}
        previewLabel={
          historyPreview === undefined
            ? undefined
            : `Revision ${historyPreview.document.metadata.headRevision}`
        }
        previewRef={previewRef}
        metadata={displayedPreviewMetadata}
      />
      {displayName === undefined ? null : (
        <EditorComments
          api={api}
          authorDisplayName={displayName}
          canComment={canComment}
          canManage={permissions?.includes("manage-comments") ?? false}
          comments={comments}
          controlsAnchorRef={commentsButtonRef}
          documentId={metadata.id}
          onCommentsChange={setComments}
          previewRef={previewRef}
          previewRevision={previewRevision}
          ref={editorCommentsRef}
          sessionRef={sessionRef}
          sessionRevision={sessionRevision}
          yRevision={yRevision}
        />
      )}
      <ConfirmationDialog
        confirmLabel="Move to trash"
        description="The document will disappear from the workspace and be permanently deleted after 30 days. You can restore it from Trash until then."
        onCancel={() => setDeleteOpen(false)}
        onConfirm={() =>
          deleteDocument.execute(
            { documentId: metadata.id, expectedRevision: metadata.headRevision },
            {
              onFailure: (error) => {
                setDeleteOpen(false);
                showToast(error.message, "error");
              },
              onSuccess: () => {
                showToast("Document moved to Trash.", "success");
                navigate("/");
              },
            },
          )
        }
        open={deleteOpen}
        pending={deleteDocument.state.pending}
        title="Move this document to Trash?"
        tone="danger"
      />
      {shared && displayName === undefined ? (
        <GuestIdentityDialog
          onCancel={() => navigate(documentHref(metadata.id, metadata.rfcNumber, true, "read"))}
          onIdentify={(name) => {
            storeGuestName(name);
            setDisplayName(name);
          }}
          open
        />
      ) : null}
    </Layout.Main>
  );
}

/**
 * Completes frontmatter from the whole catalog for workspace members. The
 * catalog loads after the editor opens, so opening never waits for it.
 */
function useCatalogVocabulary(
  api: ApiClientService,
  document: DocumentResponse,
  initial: FrontmatterVocabulary,
  account: EditorScreenProps["account"],
  shared: boolean,
): FrontmatterVocabulary {
  const [vocabulary, setVocabulary] = useState(initial);
  useEffect(() => {
    if (shared || account === undefined) return;
    const fiber = browserRuntime.runFork(
      api.listDocuments().pipe(
        Effect.match({
          onFailure: () => undefined,
          onSuccess: (catalog) =>
            setVocabulary(collectFrontmatterVocabulary(document, catalog, accountPerson(account))),
        }),
      ),
    );
    return () => {
      browserRuntime.runFork(Fiber.interrupt(fiber));
    };
  }, [account, api, document, shared]);
  return vocabulary;
}

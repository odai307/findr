import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CheckCircle2, FileText, Loader2, Trash2, TriangleAlert, Upload } from 'lucide-react';
import { useId, useRef, useState, type DragEvent } from 'react';
import { api, ApiError, MAX_UPLOAD_BYTES, uploadFile, type Upload as UploadRow } from '../lib/api';
import { cn } from '../lib/cn';
import { useWorkspace } from '../lib/workspace';
import { Button } from '../ui/Button';
import { Dialog, useConfirm } from '../ui/Dialog';
import { Badge, ErrorNote } from '../ui/Surface';
import { useToast } from '../ui/Toast';

const ACCEPT = '.pdf,.docx,.pptx,.xlsx,.txt,.md,.csv';
const READABLE = /\.(pdf|docx|pptx|xlsx|txt|md|csv)$/i;

function size(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

const statusBadge = {
  processing: (
    <Badge tone="accent">
      <Loader2 className="size-3 animate-spin" aria-hidden />
      Reading…
    </Badge>
  ),
  ready: (
    <Badge tone="success">
      <CheckCircle2 className="size-3" aria-hidden />
      Searchable
    </Badge>
  ),
  unreadable: (
    <Badge tone="warning">
      <TriangleAlert className="size-3" aria-hidden />
      Name only
    </Badge>
  ),
};

/**
 * Upload files from your computer: drop them (or pick them), watch them get read, and manage
 * the ones already uploaded. Findr keeps the text it reads, not the file itself.
 */
export function UploadDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { workspace } = useWorkspace();
  const queryClient = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
  const inputId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const [sending, setSending] = useState<{ name: string; done: number; total: number } | null>(
    null,
  );
  const [problems, setProblems] = useState<string[]>([]);
  const base = `/v1/workspaces/${workspace.id}/uploads`;
  const key = ['uploads', workspace.id];

  const files = useQuery({
    queryKey: key,
    enabled: open,
    queryFn: () => api<{ data: UploadRow[] }>(base),
    // Poll while any file is still being read.
    refetchInterval: (q) =>
      q.state.data?.data.some((f) => f.status === 'processing') ? 2000 : false,
  });
  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: key });
    void queryClient.invalidateQueries({ queryKey: ['connections', workspace.id] });
  };

  const remove = useMutation({
    mutationFn: (id: string) => api(`${base}/${id}`, { method: 'DELETE' }),
    onSuccess: () => toast('File deleted'),
    onError: (err) =>
      toast(err instanceof ApiError ? err.message : 'Could not delete the file.', 'error'),
    onSettled: refresh,
  });

  async function send(list: File[]) {
    const issues: string[] = [];
    const ok = list.filter((f) => {
      if (!READABLE.test(f.name)) {
        issues.push(`${f.name}: Findr can't read this type of file.`);
        return false;
      }
      if (f.size > MAX_UPLOAD_BYTES) {
        issues.push(`${f.name}: larger than ${size(MAX_UPLOAD_BYTES)}.`);
        return false;
      }
      if (f.size === 0) {
        issues.push(`${f.name}: the file is empty.`);
        return false;
      }
      return true;
    });
    let uploaded = 0;
    for (const [i, file] of ok.entries()) {
      setSending({ name: file.name, done: i, total: ok.length });
      try {
        await uploadFile(workspace.id, file);
        uploaded++;
      } catch (err) {
        issues.push(`${file.name}: ${err instanceof ApiError ? err.message : 'upload failed.'}`);
      }
    }
    setSending(null);
    setProblems(issues);
    if (uploaded) toast(`${uploaded} file${uploaded === 1 ? '' : 's'} uploaded; reading now`);
    refresh();
  }

  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    setDragging(false);
    if (!sending) void send([...e.dataTransfer.files]);
  };

  const rows = files.data?.data ?? [];

  return (
    <Dialog
      open={open}
      onClose={() => {
        setProblems([]);
        onClose();
      }}
      title="Upload files"
      description="PDF, Word, PowerPoint, Excel, .txt, .md and .csv, up to 4 MB each. Findr keeps the text it reads, not the file."
      wide
    >
      <div className="flex flex-col gap-4 pb-1">
        <label
          htmlFor={inputId}
          onDragOver={(e) => {
            e.preventDefault();
            setDragging(true);
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={onDrop}
          className={cn(
            'flex cursor-pointer flex-col items-center gap-2 rounded-lg border-2 border-dashed px-4 py-8 text-center text-sm transition-colors',
            dragging ? 'border-accent bg-accent-soft' : 'border-line hover:border-accent',
            sending && 'pointer-events-none opacity-70',
          )}
        >
          {sending ? (
            <>
              <Loader2 className="size-6 animate-spin text-accent" aria-hidden />
              <span>
                Uploading {sending.name} ({sending.done + 1} of {sending.total})…
              </span>
            </>
          ) : (
            <>
              <Upload className="size-6 text-accent" aria-hidden />
              <span className="font-medium">Drop files here, or click to choose</span>
              <span className="text-xs text-muted">You can pick several at once</span>
            </>
          )}
          <input
            ref={inputRef}
            id={inputId}
            type="file"
            multiple
            accept={ACCEPT}
            className="sr-only"
            disabled={Boolean(sending)}
            onChange={(e) => {
              const picked = [...(e.target.files ?? [])];
              e.target.value = '';
              if (picked.length) void send(picked);
            }}
          />
        </label>

        {problems.length > 0 && (
          <ErrorNote>
            <ul className="list-disc pl-4">
              {problems.map((p) => (
                <li key={p}>{p}</li>
              ))}
            </ul>
          </ErrorNote>
        )}

        {rows.length > 0 && (
          <div>
            <p className="mb-2 text-sm font-medium">Your uploaded files ({rows.length})</p>
            <ul className="max-h-72 divide-y divide-line overflow-y-auto rounded-md border border-line">
              {rows.map((f) => (
                <li key={f.id} className="flex items-center gap-3 px-3 py-2 text-sm">
                  <FileText className="size-4 shrink-0 text-muted" aria-hidden />
                  <div className="min-w-0 flex-1">
                    <p className="truncate" title={f.filename}>
                      {f.filename}
                    </p>
                    <p className="text-xs text-muted">
                      {size(f.sizeBytes)} · {new Date(f.createdAt).toLocaleDateString()}
                      {f.error && ` · couldn't read it (${f.error}); findable by name`}
                    </p>
                  </div>
                  {statusBadge[f.status]}
                  <button
                    type="button"
                    aria-label={`Delete ${f.filename}`}
                    className="rounded p-1.5 text-muted hover:bg-surface-2 hover:text-danger"
                    onClick={async () => {
                      const ok = await confirm({
                        title: `Delete ${f.filename}?`,
                        description: 'It disappears from search right away.',
                        confirmLabel: 'Delete',
                        danger: true,
                      });
                      if (ok) remove.mutate(f.id);
                    }}
                  >
                    <Trash2 className="size-4" />
                  </button>
                </li>
              ))}
            </ul>
          </div>
        )}

        <div className="flex justify-end">
          <Button variant="ghost" onClick={onClose}>
            Done
          </Button>
        </div>
      </div>
    </Dialog>
  );
}

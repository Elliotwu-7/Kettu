import { useState, type ReactNode } from 'react'
import { newSession } from '@renderer/app/actions'
import { CloneProjectDialog } from '@renderer/features/session/new-session/clone-project-dialog'

/** Opens the clone dialog and mounts it where the sidebar opener lives. */
export function useCloneProject(hostId: string | null = null): {
  open: () => void
  dialog: ReactNode
} {
  const [open, setOpen] = useState<boolean | null>(null)
  return {
    open: () => setOpen(true),
    dialog:
      open !== null ? (
        <CloneProjectDialog
          open={open}
          onOpenChange={setOpen}
          targetHostId={hostId}
          onCloned={(path) => {
            setOpen(false)
            newSession(path)
          }}
        />
      ) : null,
  }
}

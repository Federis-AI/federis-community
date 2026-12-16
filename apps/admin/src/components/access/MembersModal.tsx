import type { Member } from "../../lib/access.js";
import { GovButton, GovEmpty, GovPill, GovTable } from "../governance-ui.js";
import { GovernanceModal } from "../GovernanceModal.js";
import { UserPicker } from "./UserPicker.js";

// Who has access to a workspace or a data domain: add someone found by search,
// or remove a member.

export function MembersModal({
  title,
  subtitle,
  members,
  emptyText,
  onAdd,
  onRemove,
  onClose
}: {
  title: string;
  subtitle: string;
  members: Member[];
  emptyText: string;
  onAdd: (userId: string) => Promise<void>;
  onRemove: (userId: string) => Promise<void>;
  onClose: () => void;
}) {
  return (
    <GovernanceModal flat title={title} subtitle={subtitle} onClose={onClose}>
      <UserPicker pickLabel="Grant" exclude={members.map((member) => member.id)} onPick={(user) => void onAdd(user.id)} />
      {members.length === 0 ? (
        <GovEmpty>{emptyText}</GovEmpty>
      ) : (
        <GovTable minWidth={360}>
          <thead>
            <tr>
              <th>User</th>
              <th style={{ textAlign: "right" }}>Action</th>
            </tr>
          </thead>
          <tbody>
            {members.map((member) => (
              <tr key={member.id}>
                <td>
                  <strong>{member.display_name ?? member.id}</strong> {member.display_name && <GovPill>{member.id}</GovPill>}
                </td>
                <td>
                  <div className="gov-row-actions">
                    <GovButton tone="danger" onClick={() => void onRemove(member.id)}>
                      Remove
                    </GovButton>
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </GovTable>
      )}
      <div className="gov-modal-actions">
        <GovButton onClick={onClose}>Done</GovButton>
      </div>
    </GovernanceModal>
  );
}

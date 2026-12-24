import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";

export type AddMethod = "login" | "add";

/** Asks for the new account's name; the CLI then handles the sign-in itself. */
export function AddAccount({ method, close, command }: { method: AddMethod | null; close: () => void; command: (text: string) => void }) {
  const [name, setName] = useState("");
  // The same rule as /account add.
  const valid = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,31}$/.test(name) && name.toLowerCase() !== "default";
  const done = () => { setName(""); close(); };
  const submit = () => {
    if (!valid) return;
    command("/account " + method + " " + name);
    done();
  };
  return (
    <Dialog open={method !== null} onOpenChange={(open) => !open && done()}>
      <DialogContent className="sm:max-w-sm">
        <DialogHeader>
          <DialogTitle>Add account</DialogTitle>
          <DialogDescription>
            Name it with letters, digits, ".", "_" or "-". {method === "login" ? "A sign-in window opens for you to sign in with your email; you can also paste a sessionKey." : "You paste its sessionKey next."}
          </DialogDescription>
        </DialogHeader>
        <Input autoFocus aria-label="Account name" placeholder="work" maxLength={32} value={name}
          onChange={(e) => setName(e.target.value)} onKeyDown={(e) => e.key === "Enter" && submit()} />
        <Button disabled={!valid} onClick={submit}>Continue</Button>
      </DialogContent>
    </Dialog>
  );
}

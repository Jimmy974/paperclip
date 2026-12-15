import type { AuthSession } from "@paperclipai/shared";
import { ArrowRight, LoaderCircle, ShieldCheck } from "lucide-react";
import { describeError } from "@/api/errors";
import { useSignOut } from "@/hooks/useSignOut";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { TwoFactorSettings } from "@/components/TwoFactorSettings";

/** True while the account was told to enrol a second factor and has not finished. */
export function needsTwoFactorEnrollment(session: AuthSession | null | undefined): boolean {
  return session?.user.twoFactorRequired === true && session.user.twoFactorEnabled !== true;
}

/**
 * The only screen an account sees while it owes a second factor: the server
 * refuses it the rest of the API until an authenticator app is verified.
 *
 * It stays up after the code is accepted (`enrolled`) until the user chooses
 * to continue, because the backup codes are on screen and are not shown again.
 */
export function TwoFactorEnrollmentRequired({
  enrolled,
  onContinue,
}: {
  enrolled: boolean;
  onContinue: () => void;
}) {
  const signOutMutation = useSignOut();

  return (
    <div className="mx-auto max-w-2xl px-4 py-10" data-testid="two-factor-enrollment-required">
      <Card className="block space-y-6 p-6">
        <div className="space-y-2">
          <h1 className="text-xl font-semibold">
            {enrolled ? "Two-factor authentication is on" : "Set up two-factor authentication"}
          </h1>
          <p className="text-sm text-muted-foreground">
            {enrolled
              ? "Save your backup codes before you continue. You will be asked for a code from your authenticator app each time you sign in."
              : "This Paperclip instance requires new accounts to sign in with a code from an authenticator app. Set it up now to continue."}
          </p>
        </div>

        <TwoFactorSettings enabled={enrolled} available manageWhenEnabled={false} />

        {signOutMutation.error ? (
          <div role="alert" className="rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-sm text-destructive">
            {describeError(signOutMutation.error).body}
          </div>
        ) : null}

        <div className="flex items-center justify-between gap-3 border-t border-border pt-4">
          <Button
            type="button"
            variant="outline"
            onClick={() => signOutMutation.mutate()}
            disabled={signOutMutation.isPending}
          >
            {signOutMutation.isPending ? <LoaderCircle className="size-4 animate-spin" /> : null}
            Sign out
          </Button>
          {enrolled ? (
            <Button type="button" onClick={onContinue}>
              <ShieldCheck className="size-4" />
              Continue
              <ArrowRight className="size-4" />
            </Button>
          ) : null}
        </div>
      </Card>
    </div>
  );
}

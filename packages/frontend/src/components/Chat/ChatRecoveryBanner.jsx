import { useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { useAuthStore } from "@store/useAuthStore";

const STORAGE_KEY = "dismissed_chat_recovery_notice_2026_12_30";
const HIDDEN_PATHS = ["/login", "/signup", "/profile", "/reset-password", "/plan"];

const readDismissed = () => {
  try {
    return window.localStorage.getItem(STORAGE_KEY) === "1";
  } catch {
    return false;
  }
};

export const ChatRecoveryBanner = () => {
  const location = useLocation();
  const navigate = useNavigate();
  const { isAuthenticated } = useAuthStore();
  const [dismissed, setDismissed] = useState(readDismissed);
  const [expanded, setExpanded] = useState(false);

  if (dismissed || HIDDEN_PATHS.includes(location.pathname)) return null;

  const handleDismiss = () => {
    setDismissed(true);
    try {
      window.localStorage.setItem(STORAGE_KEY, "1");
    } catch {
      // Ignore storage errors in private browsing.
    }
  };

  return (
    <div className="print:hidden bg-amber-50 border-b border-amber-200 text-amber-950 px-4 py-3">
      <div className="max-w-3xl mx-auto">
        <div className="flex items-start justify-between gap-3">
          <div className="space-y-1.5 flex-1">
            <p className="text-sm font-semibold">
              Trouble signing in to Element X chat?
            </p>
            <p className="text-xs text-amber-900 leading-relaxed">
              An automatic cleanup accidentally locked some chat accounts this morning. It has been turned off and your chat rooms are still intact.
            </p>
            <div className="flex flex-wrap items-center gap-2 pt-1">
              <button
                type="button"
                onClick={() => setExpanded((v) => !v)}
                className="text-xs font-semibold px-3 py-1.5 rounded-lg bg-amber-900 text-white hover:bg-amber-800 transition-colors"
              >
                {expanded ? "Hide troubleshooting steps" : "See how to get back in"}
              </button>
              <button
                type="button"
                onClick={() =>
                  navigate(isAuthenticated ? "/account?tab=Chat" : "/login")
                }
                className="text-xs font-semibold px-3 py-1.5 rounded-lg bg-white border border-amber-300 text-amber-950 hover:bg-amber-100 transition-colors"
              >
                {isAuthenticated ? "Open Account → Chat" : "Sign in to check Chat"}
              </button>
            </div>
          </div>

          <button
            type="button"
            onClick={handleDismiss}
            aria-label="Dismiss chat notice"
            className="text-amber-800 hover:text-amber-950 p-1 rounded-md text-lg leading-none shrink-0"
          >
            ×
          </button>
        </div>

        {expanded && (
          <div className="mt-3 pt-3 border-t border-amber-200 space-y-2.5 text-xs text-amber-950">
            <p className="font-semibold">Steps for the Element X app:</p>
            <ol className="list-decimal pl-5 space-y-1.5 leading-relaxed">
              <li>
                <strong>Force-close the Element X app</strong> completely (swipe it out of Recent Apps) and reopen it. If Element X showed{" "}
                <em>&ldquo;Device removed&rdquo;</em>, tap <strong>OK</strong>.
              </li>
              <li>
                In <strong>Element X</strong>, sign in with server <strong>ozark-fellowship.netlify.app</strong>, your <strong>chat username</strong>, and your{" "}
                <strong>chat password</strong>.{" "}
                <span className="font-medium">
                  Note: Your Element X chat password is separate from your Fellowship website password.
                </span>
              </li>
              <li>
                <strong>If Element X says &ldquo;Incorrect username or password&rdquo;:</strong> On this Fellowship website, open{" "}
                <strong>Account → Chat</strong> (the <strong>Chat</strong> tab, <em>not</em> the Password tab) to set or collect your{" "}
                <strong>chat password</strong> (at least 10 characters), then tap{" "}
                <strong>Open chat in Element X</strong>.
              </li>
              <li>
                <strong>If Element X sits and spins on &ldquo;Continue&rdquo;:</strong> Force-close Element X again, try toggling Wi-Fi off (use cellular), or clear the Element X app cache in your phone&apos;s Settings → Apps → Element X → Storage.
              </li>
              <li>
                <strong>Older messages say &ldquo;Waiting for this message&rdquo; in Element X:</strong> New messages will work normally! Because chats are end-to-end encrypted, signing back in starts a new device session. If you saved a <strong>Recovery Key</strong>, open the <strong>Element X app → tap your profile picture (top-left) → Settings → Encryption / Chat Backup</strong> (or the verify banner) and enter your Recovery Key to unlock older messages. If you don&apos;t have a Recovery Key, older encrypted messages from before today can&apos;t be unlocked, but all new messages going forward will work normally (save your new Recovery Key under <strong>Settings → Encryption</strong> in Element X for the future).
              </li>
            </ol>
            <p className="text-amber-900">
              Still seeing <em>&ldquo;User account has been locked&rdquo;</em> in Element X? Let an admin know so they can re-enable your account.
            </p>
          </div>
        )}
      </div>
    </div>
  );
};

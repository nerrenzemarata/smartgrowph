import { auth, currentUser } from "@clerk/nextjs/server";
import { BrandLogo } from "@/components/brand-logo";
import { mintAppToken } from "@/lib/app-token";

// /app-link: signs the SmartGrow mobile app in as the website user.
// The app opens this page in the phone's browser (Google sign-in is blocked inside
// apps). Once the user is signed in here, the page hands a token back to the app
// through the smartgrow://auth link, which Android routes to the installed app.

export const dynamic = "force-dynamic";

export default async function AppLinkPage() {
  const { userId, redirectToSignIn } = await auth();
  if (!userId) return redirectToSignIn({ returnBackUrl: "/app-link" });

  const user = await currentUser();
  const name = user?.fullName || user?.primaryEmailAddress?.emailAddress || "your account";
  const appUrl = `smartgrow://auth?token=${encodeURIComponent(mintAppToken(userId))}`;

  return (
    <main className="dark min-h-screen bg-background text-foreground flex items-center justify-center p-6">
      <div className="w-full max-w-sm rounded-3xl border border-border bg-card p-8 text-center shadow-lg">
        <BrandLogo size={56} className="mx-auto" priority />
        <p className="mt-6 text-[10px] font-bold uppercase tracking-[0.14em] text-emerald-400">
          SmartGrow Mobile
        </p>
        <h1 className="mt-2 text-2xl font-extrabold tracking-tight">Sign in to the app</h1>
        <p className="mt-2 text-sm text-muted-foreground">
          Signing the SmartGrow app in as <b className="text-foreground">{name}</b>. Your role on the
          website decides what you can do in the app.
        </p>
        <a
          href={appUrl}
          className="mt-6 block rounded-2xl bg-primary px-4 py-3 font-bold text-primary-foreground"
        >
          Open the SmartGrow app
        </a>
        <p className="mt-4 text-xs text-muted-foreground">
          Nothing happened? Make sure the SmartGrow app is installed, then tap the button again.
        </p>
      </div>
      {/* Try to switch back to the app straight away. */}
      <script dangerouslySetInnerHTML={{ __html: `setTimeout(function(){location.href=${JSON.stringify(appUrl)}},600)` }} />
    </main>
  );
}

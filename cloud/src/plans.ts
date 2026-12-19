/**
 * Plan limits (plan §5 and §15; owner, 2026-12-14). Sizes are decimal bytes.
 *
 * The API checks what it can see without unpacking: the package header and its total size. The
 * per-file-type limits apply to the files inside a package, so the app and the cloud's upload
 * screen check them before sending (they have the files); the total limit backs them up here.
 */
export interface Plan {
	storage: number;
	maxPart: number;
	perType: { step: number; pdf: number; dxf: number; image: number };
	/** Saved versions kept per part, counting the current one; versions kept permanently are extra (plan §9). */
	versions: number;
	/** Files are deleted 90 days after upload. */
	expires: boolean;
}

export type PlanName = "free" | "pro" | "team";

export const PLANS: Record<"free" | "pro", Plan> = {
	free: { storage: 1_000_000_000, maxPart: 50_000_000, perType: { step: 50_000_000, pdf: 25_000_000, dxf: 25_000_000, image: 10_000_000 }, versions: 1, expires: true },
	pro: { storage: 25_000_000_000, maxPart: 250_000_000, perType: { step: 250_000_000, pdf: 100_000_000, dxf: 100_000_000, image: 25_000_000 }, versions: 10, expires: false },
};

/**
 * Team accounts (owner, 2026-12-19): up to 10 seats, storage per seat. Free during the preview, with the
 * Free plan's rules apart from storage (1 GB a seat). Once paid: Pro's rules and 25 GB a seat; set
 * TEAM_PAID to switch.
 */
export const TEAM_PAID = false;
export const TEAM_MAX_SEATS = 10;
export const TEAM_MIN_SEATS = 2;
export const TEAM_SEAT_STORAGE = TEAM_PAID ? 25_000_000_000 : 1_000_000_000;

/** The limits for an account: its plan, and for Team its seats. */
export function planOf(account: { plan: string; seats: number }): Plan {
	if (account.plan === "team") {
		const base = TEAM_PAID ? PLANS.pro : PLANS.free;
		return { ...base, storage: TEAM_SEAT_STORAGE * Math.max(1, account.seats) };
	}
	return account.plan === "pro" ? PLANS.pro : PLANS.free;
}

/** Is this a Portable Part package (docs/ppf-spec.md §3) within the plan's size? */
export function checkPackage(bytes: Uint8Array, plan: Plan): { status: number; error: string } | null {
	if (bytes.length < 3) return { status: 400, error: "That isn't a Portable Part." };
	if (bytes.length > plan.maxPart) return { status: 413, error: `Parts can be up to ${plan.maxPart / 1_000_000} MB on your plan.` };
	if (bytes[0] !== 1) return { status: 400, error: "That isn't a Portable Part (unknown format version)." };
	const codec = bytes[1] & 0x0f;
	if (codec !== 0 && codec !== 1) return { status: 400, error: "That isn't a Portable Part (unknown compression)." };
	return null;
}

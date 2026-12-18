// $STARKPAD migration (page /starknet/migrate, API /api/starknet/migration): DARK unless NEXT_PUBLIC_STARKPAD_MIGRATE=1.
// Off: the page is a 404 and the API answers 404. Nothing links to the page until the owner turns it on.
export const STARKPAD_MIGRATE = process.env.NEXT_PUBLIC_STARKPAD_MIGRATE === "1";

/** The site path of the migration page. */
export const MIGRATE_PATH = "/starknet/migrate";

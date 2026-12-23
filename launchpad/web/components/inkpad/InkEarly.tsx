import { inkEarlyScript } from "@/lib/inkpad/early";

/** Asks `urls` (exactly as the page's own reads name them) before any other script has come. */
export const InkEarly = ({ urls }: { urls: readonly string[] }) => <script dangerouslySetInnerHTML={{ __html: inkEarlyScript(urls) }} />;

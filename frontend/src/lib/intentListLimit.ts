// The Space intents list is read page by page (intentsService.listAll): at
// most INTENT_LIST_MAX_PAGES pages of the server's 50, so only a list this long
// may have been cut. Kept apart from the service so pages that mock it still
// see the real limit.
export const INTENT_LIST_MAX_PAGES = 20;
export const INTENT_LIST_CAP = INTENT_LIST_MAX_PAGES * 50;

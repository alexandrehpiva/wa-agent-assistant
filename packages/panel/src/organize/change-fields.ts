/** The names of the fields a change row lists in `fields` and keys in `before` and `after`. */
export const ChangeField = {
  Title: "title",
  Description: "description",
  Color: "color",
  Order: "order",
  Locked: "locked",
  State: "state",
  Status: "status",
  GroupId: "groupId",
  MergedInto: "mergedInto",
  Sessions: "sessions",
  Events: "events",
  PendingTitle: "pendingTitle",
  PendingStatus: "pendingStatus",
  PendingDetail: "pendingDetail",
  DetailBy: "detailBy",
  DoneAt: "doneAt",
  DoneBy: "doneBy",
  TitleBy: "titleBy",
} as const;
export type ChangeField = (typeof ChangeField)[keyof typeof ChangeField];

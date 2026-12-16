import { render } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { App } from "../App.js";
import type { EventSourceFactory } from "../data/live.js";
import { FakeEventSource, type FakeFetch } from "./fakes.js";

export function renderApp(fake: FakeFetch, hash = "", beside?: ReactNode, createXhr?: () => XMLHttpRequest) {
  window.location.hash = hash;
  FakeEventSource.reset();
  const createEventSource: EventSourceFactory = (url) => new FakeEventSource(url);
  const user = userEvent.setup();
  const view = render(
    <App
      fetchFn={fake.fetchFn}
      createEventSource={createEventSource}
      createXhr={createXhr}
      beside={beside}
    />,
  );
  return { user, ...view };
}

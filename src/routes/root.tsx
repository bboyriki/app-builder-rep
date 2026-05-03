import { createRootRoute, Outlet } from "@tanstack/react-router";
import Layout from "../app/layout";
import { NotificationHandler } from "../components/NotificationHandler";

export const rootRoute = createRootRoute({
  component: () => (
    <Layout>
      <NotificationHandler />
      <Outlet />
    </Layout>
  ),
});

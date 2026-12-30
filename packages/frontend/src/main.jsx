import React, { useEffect } from "react";
import ReactDOM from "react-dom/client";
import "./index.css";
import 'react-day-picker/dist/style.css';
import { createBrowserRouter, RouterProvider, useLocation, useNavigate } from "react-router-dom";
import { FilteredReadingPlan } from "@components/ReadingPlan/FilteredReadingPlan/FilteredReadingPlan";
import { SongList } from "@components/Songs/SongList";
import { Song } from "@components/Songs/Song";
import { ReadingTable } from "@components/Songs/Bible-Reading-Plan/ReadingTable";
import { Verse } from "@components/Study/Verse";
import { Bible } from "@components/Bible/Bible";
import { QueryClient, QueryClientProvider } from "react-query";
import { Calendar } from "@components/Calendar/Calendar";
import { EventDetailsPage } from "@components/Calendar/EventDetailsPage";
import { Directory } from "@components/Directory/Directory";
import { Files } from "@components/Files/Files";
import { MembersChat } from "@components/Admin/MembersChat";
import { JoinChat } from "@components/Chat/JoinChat";
import { ChatRecoveryBanner } from "@components/Chat/ChatRecoveryBanner";
import { ProtectedRoute } from "@components/ProtectedRoute/ProtectedRoute";
import { Nav } from "@components/Shared/Nav/Nav";
import { BottomTabBar } from "@components/Shared/Nav/BottomTabBar";
import { useAuthStore } from "@store/useAuthStore";
import { Outlet } from "react-router-dom";
import { Layout } from "shared/Layout/Layout";
import { Login } from "@components/auth/Login";
import { ResetPassword } from "@components/auth/ResetPassword";
import { supabase } from "@/supabaseClient";
import { ToastContainer } from "react-toastify";
// import * as Sentry from "@sentry/react";
import { Signup } from "@components/auth/Signup";
import { StepForm } from "@components/Form/StepForm";
import { Account } from "@components/Account/Account";
import { ThemeProvider } from "@components/ThemeProvider/ThemeProvider";
import GlobalErrorBoundary from "@components/ErrorBoundary/GlobalErrorBoundary";
import { TestErrorBoundary } from "@components/ErrorBoundary/TestErrorBoundary";
import "@/utils/pwa"; // Initialize PWA functionality


const env = import.meta.env;

// Sentry initialization removed for debugging

const RootLayout = () => {
  const navigate = useNavigate();
  const location = useLocation();

  useEffect(() => {
    // Initialize auth listener once when app starts
    useAuthStore.getState().initAuthListener();
  }, []);

  useEffect(() => {
    const {
      data: { subscription },
    } = supabase.auth.onAuthStateChange((event) => {
      if (event === "PASSWORD_RECOVERY" && location.pathname !== "/reset-password") {
        navigate("/reset-password", { replace: true });
      }
    });
    return () => subscription.unsubscribe();
  }, [navigate, location.pathname]);

  return (
    <Layout>
      <Nav />
      <ChatRecoveryBanner />
      <ToastContainer position="top-center" />
      <div className="flex-1 overflow-y-auto pb-16 md:pb-0 print:overflow-visible print:pb-0">
        <Outlet />
      </div>
      <BottomTabBar />
    </Layout>
  );
};

const router = createBrowserRouter([
  {
    path: "/",
    element: <RootLayout />,
    children: [
      {
        index: true,
        element: <FilteredReadingPlan />,
      },
      {
        path: "songs",
        element: <SongList />,
      },
      {
        path: "songs/:songId",
        element: <Song />,
      },
      {
        path: "plan",
        element: <ReadingTable />,
      },
      {
        path: "study",
        element: <Bible />,
      },
      {
        path: "login",
        element: <Login />,
      },
      {
        path: "reset-password",
        element: <ResetPassword />,
      },
      {
        path: "signup",
        element: <Signup />,
      },
      {
        path: "account",
        element: (
          <ProtectedRoute>
            <Account />
          </ProtectedRoute>
        ),
      },
      {
        path: "calendar",
        element: (
          <ProtectedRoute>
            <Calendar />
          </ProtectedRoute>
        ),
      },
      {
        path: "directory",
        element: (
          <ProtectedRoute>
            <Directory />
          </ProtectedRoute>
        ),
      },
      {
        path: "files",
        element: (
          <ProtectedRoute>
            <Files />
          </ProtectedRoute>
        ),
      },
      {
        path: "admin/members",
        element: (
          <ProtectedRoute>
            <MembersChat />
          </ProtectedRoute>
        ),
      },
      {
        path: "chat/join",
        element: (
          <ProtectedRoute>
            <JoinChat />
          </ProtectedRoute>
        ),
      },
      {
        path: "events/:eventId",
        element: (
          <ProtectedRoute>
            <EventDetailsPage />
          </ProtectedRoute>
        ),
      },
      {
        path: "profile",
        element: (
          <ProtectedRoute>
            <StepForm />
          </ProtectedRoute>
        ),
      },
      {
        path: "test-error-boundary",
        element: <TestErrorBoundary />,
      },
    ],
  },

  { path: "study/:book/:chapter/:verse", element: <Verse /> },
]);

const queryClient = new QueryClient();

ReactDOM.createRoot(document.getElementById("root")).render(
  <React.StrictMode>
    <QueryClientProvider client={queryClient}>
      <ThemeProvider>
        <GlobalErrorBoundary>
          <RouterProvider router={router} />
        </GlobalErrorBoundary>
      </ThemeProvider>
    </QueryClientProvider>
  </React.StrictMode>
);

import { useState, useMemo, useRef } from "react";
import readingPlan from "data/bible_plan.json";
import { ReadingItem } from "../ReadingItem/ReadingItem";
import { ErrorBoundary } from "react-error-boundary";
import { MonthlyEventsPreview } from "@components/Calendar/MonthlyEventsPreview";
import { WeeklyPrayerRequests } from "../../PrayerRequest/WeeklyPrayerRequests";

const formatLocalIsoDate = (date) => {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
};

const parseLocalDate = (dateStr) => {
  const [year, month, day] = dateStr.split("-").map(Number);
  return new Date(year, month - 1, day);
};

const getStartOfWeek = (dateStr) => {
  const d = parseLocalDate(dateStr);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() - d.getDay());
};

const getEndOfWeek = (dateStr) => {
  const start = getStartOfWeek(dateStr);
  return new Date(start.getFullYear(), start.getMonth(), start.getDate() + 6);
};

export const FilteredReadingPlan = () => {
  const [selectedDate, setSelectedDate] = useState(() =>
    formatLocalIsoDate(new Date())
  );
  const dateInputRef = useRef(null);

  const startOfWeek = getStartOfWeek(selectedDate);
  const endOfWeek = getEndOfWeek(selectedDate);
  const isShabbat = endOfWeek.getDay() === new Date().getDay();

  const weeklyReadings = useMemo(() => {
    if (!readingPlan?.length) return [];
    const start = getStartOfWeek(selectedDate);
    const end = getEndOfWeek(selectedDate);
    return readingPlan.filter((entry) => {
      const entryDate = parseLocalDate(entry.date);
      return entryDate >= start && entryDate <= end;
    });
  }, [selectedDate]);

  const currentWeekNumber = weeklyReadings[0]?.week ?? null;

  const groupedStories = useMemo(() => {
    const hasStories = weeklyReadings.some((r) => r.storyNumber != null);
    if (!hasStories) return null;
    const stories = [];
    const byStory = new Map();
    for (const reading of weeklyReadings) {
      if (!reading.passage) continue;
      const key = reading.storyNumber ?? "other";
      if (!byStory.has(key)) {
        const group = {
          storyNumber: reading.storyNumber,
          storyTitle: reading.storyTitle,
          readings: [],
        };
        byStory.set(key, group);
        stories.push(group);
      }
      byStory.get(key).readings.push(reading);
    }
    return stories;
  }, [weeklyReadings]);

  const catchUpNotes = useMemo(
    () => weeklyReadings.filter((r) => !r.passage && r.note),
    [weeklyReadings]
  );

  const fmtShort = (d) =>
    d.toLocaleDateString("en-US", { month: "short", day: "numeric" });
  const fmtWeekOf = (d) =>
    d.toLocaleDateString("en-US", {
      month: "short",
      day: "numeric",
      year: "numeric",
    });
  const dateRange = `${fmtShort(startOfWeek)} – ${fmtShort(endOfWeek)}`;
  const weekOfLabel = `Week of ${fmtWeekOf(startOfWeek)}`;

  return (
    <div className="px-4 py-5 space-y-5 max-w-lg mx-auto">
      <MonthlyEventsPreview />

      {/* Header */}
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-[22px] font-bold text-[#0b2020]">Reading Plan</h1>
          <p className="text-xs text-[#3d6e70]">
            Two-Year New Testament Reading Plan
            {currentWeekNumber ? ` · Week ${currentWeekNumber}` : ""}
          </p>
        </div>
        <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="#0e9496" className="w-6 h-6 shrink-0">
          <path strokeLinecap="round" strokeLinejoin="round" d="M12 6.042A8.967 8.967 0 0 0 6 3.75c-1.052 0-2.062.18-3 .512v14.25A8.987 8.987 0 0 1 6 18c2.305 0 4.408.867 6 2.292m0-14.25a8.966 8.966 0 0 1 6-2.292c1.052 0 2.062.18 3 .512v14.25A8.987 8.987 0 0 0 18 18a8.967 8.967 0 0 0-6 2.292m0-14.25v14.25" />
        </svg>
      </div>

      {/* Date picker */}
      <div
        className="relative flex items-center justify-between bg-white border border-[#c8e8e9] rounded-xl px-4 py-3 cursor-pointer"
        onClick={() => dateInputRef.current?.showPicker()}
      >
        <div className="flex flex-col">
          <span className="text-sm font-semibold text-[#0b2020]">{weekOfLabel}</span>
          <span className="text-xs text-[#3d6e70]">{dateRange}</span>
        </div>
        <input
          ref={dateInputRef}
          type="date"
          className="absolute inset-0 opacity-0 cursor-pointer w-full h-full"
          value={selectedDate}
          onChange={(e) => {
            if (e.target.value) setSelectedDate(e.target.value);
          }}
        />
        <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.8} stroke="#0e9496" className="w-5 h-5 shrink-0">
          <path strokeLinecap="round" strokeLinejoin="round" d="M6.75 3v2.25M17.25 3v2.25M3 18.75V7.5a2.25 2.25 0 0 1 2.25-2.25h13.5A2.25 2.25 0 0 1 21 7.5v11.25m-18 0A2.25 2.25 0 0 0 5.25 21h13.5A2.25 2.25 0 0 0 21 18.75m-18 0v-7.5A2.25 2.25 0 0 1 5.25 9h13.5A2.25 2.25 0 0 1 21 11.25v7.5" />
        </svg>
      </div>

      {isShabbat && (
        <p className="text-center text-[#0e9496] font-semibold">Shabbat Shalom! 🎺</p>
      )}

      {/* Readings */}
      {catchUpNotes.length > 0 ? (
        <div className="bg-white border border-[#c8e8e9] rounded-xl p-4 text-center space-y-1">
          <p className="text-sm font-semibold text-[#0b2020]">Catch-Up Week</p>
          {catchUpNotes.map((item, idx) => (
            <p key={idx} className="text-sm text-[#3d6e70]">
              {item.note}
            </p>
          ))}
        </div>
      ) : groupedStories ? (
        <div className="space-y-4">
          {groupedStories.map((story) => (
            <div
              key={story.storyNumber}
              className="bg-white border border-[#c8e8e9] rounded-xl p-3 space-y-2"
            >
              <p className="text-xs font-semibold text-[#0b7678]">
                Story {story.storyNumber}: {story.storyTitle}
              </p>
              <div className="space-y-2">
                {story.readings.map((reading, index) => (
                  <ErrorBoundary key={`${story.storyNumber}-${index}`} FallbackComponent={() => null}>
                    <ReadingItem passage={reading.passage} />
                  </ErrorBoundary>
                ))}
              </div>
            </div>
          ))}
        </div>
      ) : weeklyReadings.length > 0 ? (
        <div className="space-y-2">
          {weeklyReadings.map((reading, index) =>
            reading.passage
              ? reading.passage.split("; ").map((passage, i) => (
                  <ErrorBoundary key={`${index}-${i}`} FallbackComponent={() => null}>
                    <ReadingItem key={`${index}-${i}`} passage={passage} />
                  </ErrorBoundary>
                ))
              : null
          )}
        </div>
      ) : (
        <p className="text-center text-[#3d6e70] text-sm py-6">No readings scheduled for this week.</p>
      )}

      {/* Seed Scroll app links */}
      <div className="space-y-3 pt-2">
        <p className="text-center text-xs text-[#3d6e70]">Read on mobile with the Seed Scroll app</p>
        <div className="flex gap-3 justify-center">
          <a
            href="https://play.google.com/store/apps/details?id=com.anonymous.socialbibleapp"
            target="_blank"
            rel="noopener noreferrer"
            className="flex items-center gap-2 bg-[#0e9496] text-white text-sm font-semibold px-4 py-2.5 rounded-full"
          >
            <svg xmlns="http://www.w3.org/2000/svg" fill="currentColor" viewBox="0 0 24 24" className="w-4 h-4">
              <path d="M3.18 23.76c.3.17.64.24.99.19l12.6-7.27-2.79-2.79L3.18 23.76zm16.5-10.64L16.6 11l-3.07 3.07 3.07 3.07 3.1-1.79a1.5 1.5 0 0 0 0-2.23zM4.17.05A1.5 1.5 0 0 0 3 1.46v21.08l11-11L4.17.05zm8.29 8.87L4.17.05l10.43 6.02-2.14 2.85z"/>
            </svg>
            Android
          </a>
          <a
            href="https://apps.apple.com/us/app/seed-scroll-bible-study/id6759810895"
            target="_blank"
            rel="noopener noreferrer"
            className="flex items-center gap-2 bg-[#0e9496] text-white text-sm font-semibold px-4 py-2.5 rounded-full"
          >
            <svg xmlns="http://www.w3.org/2000/svg" fill="currentColor" viewBox="0 0 24 24" className="w-4 h-4">
              <path d="M18.71 19.5c-.83 1.24-1.71 2.45-3.05 2.47-1.34.03-1.77-.79-3.29-.79-1.53 0-2 .77-3.27.82-1.31.05-2.3-1.32-3.14-2.53C4.25 17 2.94 12.45 4.7 9.39c.87-1.52 2.43-2.48 4.12-2.51 1.28-.02 2.5.87 3.29.87.78 0 2.26-1.07 3.8-.91.65.03 2.47.26 3.64 1.98-.09.06-2.17 1.28-2.15 3.81.03 3.02 2.65 4.03 2.68 4.04-.03.07-.42 1.44-1.38 2.83M13 3.5c.73-.83 1.94-1.46 2.94-1.5.13 1.17-.34 2.35-1.04 3.19-.69.85-1.83 1.51-2.95 1.42-.15-1.15.41-2.35 1.05-3.11z"/>
            </svg>
            iOS
          </a>
        </div>
        <div className="flex justify-center">
          <a href="/plan" className="flex items-center gap-1 text-sm text-[#0e9496] font-medium">
            View full 2-year reading plan
            <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={2} stroke="currentColor" className="w-4 h-4">
              <path strokeLinecap="round" strokeLinejoin="round" d="M13.5 4.5 21 12m0 0-7.5 7.5M21 12H3" />
            </svg>
          </a>
        </div>
      </div>

      <WeeklyPrayerRequests />
    </div>
  );
};

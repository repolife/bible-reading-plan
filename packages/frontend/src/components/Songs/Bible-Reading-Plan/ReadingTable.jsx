import { useMemo } from "react";
import readingPlan from "data/bible_plan.json";
import { ScrollToTop } from "@components/Shared/ScrollToTop";

const formatWeekOf = (dateStr) => {
  const [year, month, day] = dateStr.split("-").map(Number);
  return new Date(year, month - 1, day).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
  });
};

const groupByWeek = (readings) => {
  const weeks = [];
  const byWeek = new Map();

  for (const reading of readings) {
    const key = reading.week ?? reading.date;
    if (!byWeek.has(key)) {
      const group = {
        week: reading.week,
        date: reading.date,
        stories: [],
        storyMap: new Map(),
        passages: [],
        notes: [],
      };
      byWeek.set(key, group);
      weeks.push(group);
    }

    const group = byWeek.get(key);
    if (!reading.passage && reading.note) {
      group.notes.push(reading.note);
    } else if (reading.storyNumber != null) {
      if (!group.storyMap.has(reading.storyNumber)) {
        const story = {
          storyNumber: reading.storyNumber,
          storyTitle: reading.storyTitle,
          passages: [],
        };
        group.storyMap.set(reading.storyNumber, story);
        group.stories.push(story);
      }
      group.storyMap.get(reading.storyNumber).passages.push(reading.passage);
    } else if (reading.passage) {
      group.passages.push(reading.passage);
    }
  }

  return weeks;
};

export const ReadingTable = () => {
  const { yearOneWeeks, yearTwoWeeks } = useMemo(() => {
    const allWeeks = groupByWeek(readingPlan);
    return {
      yearOneWeeks: allWeeks.filter((w) => w.week <= 52),
      yearTwoWeeks: allWeeks.filter((w) => w.week > 52),
    };
  }, []);

  return (
    <div className="max-w-6xl mx-auto px-4 py-6 print:max-w-none print:px-0 print:py-0">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 mb-6 print:mb-4">
        <div>
          <h1 className="text-2xl font-bold text-[#0b2020] print:text-xl">
            Two-Year New Testament Reading Plan
          </h1>
          <p className="text-sm text-[#3d6e70] print:text-xs print:text-black">
            104 weekly assignments · Beginning Week of Jan 3, 2027 (Weeks 26, 52, 78 &amp; 104 are catch-up weeks)
          </p>
        </div>
        <button
          type="button"
          onClick={() => window.print()}
          className="print:hidden self-start sm:self-auto inline-flex items-center gap-2 bg-[#0e9496] hover:bg-[#0b7678] text-white text-sm font-semibold px-4 py-2 rounded-lg transition-colors"
        >
          <svg
            xmlns="http://www.w3.org/2000/svg"
            fill="none"
            viewBox="0 0 24 24"
            strokeWidth={1.8}
            stroke="currentColor"
            className="w-4 h-4"
          >
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              d="M6.72 13.829c-.24.03-.48.062-.72.096m.72-.096a42.415 42.415 0 0 1 10.56 0m-10.56 0L6.34 18m10.94-4.171c.24.03.48.062.72.096m-.72-.096L17.66 18m0 0 .229 2.523a1.125 1.125 0 0 1-1.12 1.227H7.231c-.662 0-1.18-.568-1.12-1.227L6.34 18m11.318 0h1.091A2.25 2.25 0 0 0 21 15.75V9.456c0-1.081-.768-2.015-1.837-2.175a48.055 48.055 0 0 0-1.913-.247M6.34 18H5.25A2.25 2.25 0 0 1 3 15.75V9.456c0-1.081.768-2.015 1.837-2.175a48.041 48.041 0 0 1 1.913-.247m10.5 0a48.536 48.536 0 0 0-10.5 0m10.5 0V3.375c0-.621-.504-1.125-1.125-1.125h-8.25c-.621 0-1.125.504-1.125 1.125v3.659M18 10.5h.008v.008H18V10.5Zm-3 0h.008v.008H15V10.5Z"
            />
          </svg>
          Print / Save PDF
        </button>
      </div>

      {/* Year 1 */}
      <section className="mb-8 print:mb-6">
        <h2 className="text-lg font-bold text-[#0b7678] mb-3 print:text-base print:text-black">
          Year 1 (Weeks 1–52) — Merged Gospel Stories 1–299
        </h2>
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 print:grid-cols-2 gap-3 print:gap-2">
          {yearOneWeeks.map((week) => (
            <div
              key={week.week}
              className="break-inside-avoid bg-white border border-[#c8e8e9] print:border-black rounded-lg print:rounded-none p-3 print:p-2 flex flex-col"
            >
              <div className="flex items-baseline justify-between gap-2 border-b border-[#e7f4f5] print:border-gray-300 pb-1.5 mb-2">
                <span className="text-xs font-bold text-[#0b7678] print:text-black">
                  Week {week.week}
                </span>
                <span className="text-xs font-semibold text-[#0b2020] print:text-black">
                  Week of {formatWeekOf(week.date)}
                </span>
              </div>

              {week.notes.length > 0 ? (
                <p className="text-xs italic text-[#3d6e70] print:text-black py-1">
                  {week.notes.join(" ")}
                </p>
              ) : (
                <ul className="space-y-1.5 print:space-y-1 text-xs">
                  {week.stories.map((story) => (
                    <li key={story.storyNumber} className="leading-snug">
                      <span className="font-semibold text-[#0b2020] print:text-black">
                        {story.storyNumber}. {story.storyTitle}
                      </span>{" "}
                      <span className="text-[#3d6e70] print:text-gray-700">
                        ({story.passages.join("; ")})
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          ))}
        </div>
      </section>

      {/* Year 2 */}
      <section className="print:break-before-page">
        <h2 className="text-lg font-bold text-[#0b7678] mb-3 print:text-base print:text-black">
          Year 2 (Weeks 53–104) — Acts through Revelation
        </h2>
        <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 print:grid-cols-4 gap-3 print:gap-2">
          {yearTwoWeeks.map((week) => (
            <div
              key={week.week}
              className="break-inside-avoid bg-white border border-[#c8e8e9] print:border-black rounded-lg print:rounded-none p-3 print:p-2 flex flex-col"
            >
              <div className="border-b border-[#e7f4f5] print:border-gray-300 pb-1 mb-1.5">
                <p className="text-[11px] font-bold text-[#0b7678] print:text-black">
                  Week {week.week}
                </p>
                <p className="text-xs font-semibold text-[#0b2020] print:text-black">
                  Week of {formatWeekOf(week.date)}
                </p>
              </div>

              {week.notes.length > 0 ? (
                <p className="text-xs italic text-[#3d6e70] print:text-black py-1">
                  {week.notes.join(" ")}
                </p>
              ) : (
                <div className="space-y-0.5 text-xs text-[#0b2020] print:text-black">
                  {week.passages.map((passage, idx) => (
                    <p key={idx}>{passage}</p>
                  ))}
                </div>
              )}
            </div>
          ))}
        </div>
      </section>

      <div className="print:hidden">
        <ScrollToTop />
      </div>
    </div>
  );
};

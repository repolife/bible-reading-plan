export const Layout = ({ children }) => {
  return (
    <div className="min-h-screen bg-[#f0fafa] print:bg-white text-[#0b2020] flex flex-col">
      {children}
    </div>
  );
}

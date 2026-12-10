@echo off
REM One-time setup on Windows (needs internet ONCE). Requires Git and Node.js 18+.
cd /d "%~dp0"
if not exist WebPlotDigitizer (
  git clone https://github.com/automeris-io/WebPlotDigitizer.git || goto :error
)
cd WebPlotDigitizer
git fetch --depth 1 origin 3a3ecb11606945d0701c8a488777e6861be70056 2>nul
git checkout -q 3a3ecb11606945d0701c8a488777e6861be70056 2>nul || echo Using current WebPlotDigitizer checkout
cd ..
call npm install --no-audit --no-fund || goto :error
echo.
echo Done. Try:  node iex_wpd_batch.js --input samples --out digitized_test
goto :eof
:error
echo Setup failed.
exit /b 1

#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <string>

// npm supplies the script as one -c argument. Run the same interpreter
// inside the inherited AppContainer and Job, never the system command shell.
int wmain(int argc, wchar_t **argv) {
    if (argc != 3 || wcscmp(argv[1], L"-c")) return 125;
    wchar_t path[32768];
    if (!GetModuleFileNameW(nullptr, path, 32768)) return 125;
    std::wstring bin(path);
    bin.resize(bin.find_last_of(L'\\'));
    auto node = bin + L"\\node.exe";
    auto script = bin + L"\\..\\commands\\windows-command.mjs";
    std::wstring line = L"\"" + node + L"\" \"" + script + L"\" -c \"";
    size_t slashes = 0;
    for (const wchar_t *p = argv[2]; *p; ++p) {
        if (*p == L'\\') { ++slashes; continue; }
        line.append(*p == L'"' ? slashes * 2 + 1 : slashes, L'\\');
        line += *p;
        slashes = 0;
    }
    line.append(2 * slashes, L'\\');
    line += L'"';
    STARTUPINFOW si{};
    si.cb = sizeof(si);
    si.dwFlags = STARTF_USESTDHANDLES;
    si.hStdInput = GetStdHandle(STD_INPUT_HANDLE);
    si.hStdOutput = GetStdHandle(STD_OUTPUT_HANDLE);
    si.hStdError = GetStdHandle(STD_ERROR_HANDLE);
    PROCESS_INFORMATION pi{};
    if (!CreateProcessW(node.c_str(), line.data(), nullptr, nullptr, TRUE, 0, nullptr, nullptr, &si, &pi)) return 125;
    CloseHandle(pi.hThread);
    DWORD code;
    WaitForSingleObject(pi.hProcess, INFINITE);
    if (!GetExitCodeProcess(pi.hProcess, &code)) return 125;
    CloseHandle(pi.hProcess);
    return code;
}

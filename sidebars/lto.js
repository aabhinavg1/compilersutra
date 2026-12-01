const lto = {
  ltoSidebar: [
    {
      type: 'category',
      label: 'Link-Time Optimization (LTO)',
      collapsed: false,
      link: {
        type: 'doc',
        id: 'lto/index',
      },
      items: [
        'lto/index',
        'lto/what-is-lto',
        'lto/full-lto-vs-thinlto',
        'lto/bitcode-objects-and-linkers',
        'lto/lto-pipeline-inside-llvm',
        'lto/build-cost-and-debugging',
        'lto/roadmap',
      ],
    },
  ],
};

module.exports = lto;
